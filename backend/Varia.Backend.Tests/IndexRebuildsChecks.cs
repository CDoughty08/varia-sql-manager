using System.Collections.Concurrent;
using System.Diagnostics;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for rebuilds with cold parts (docs/search-index.md, Work that needs a cold part):
/// details digest, cold-part loads before rebuilds, partial-unit guard, Pass 1 stub/Names decisions without Known,
/// Unconfirmed &amp; PutBack on one dataset through rebuild and stub reload, off-request-path coalesced Apply with bounds,
/// droppedAt, lookup overlay, pendingPass2 &amp; Hold ChangeStamp race guard, language.hydrate routing (tracked, stub-only,
/// external, ChildrenLeftOut cut, re-created table), 4 h background re-read on Names/facts, detail lookup cold-Children load,
/// Ctrl+Shift+R with cold parts (K14), and whole-project marks with Relist (D13).
/// </summary>
internal static class IndexRebuildsChecks
{
    // Calls to BigQueryEntries.Known in this check's flow only: a process-wide count moved with every suite's builds beside it.
    // A sync method's AsyncLocal write stays with its caller, so the first read installs the counter for the check's later builds.
    private static long KnownCalls() => Volatile.Read(ref (BigQueryEntries.KnownCalls.Value ??= new()).Value);
    // Holds the coalesced Apply back while a check looks at the pending overlay; the check applies with FlushPendingApplyAsync.
    // Seconds were not enough: a starved runner passed them mid-check and the timer applied what the check expected pending.
    private static readonly TimeSpan Hold = TimeSpan.FromMinutes(10);
    // A bound on a wait that ends as soon as its task does: generous, so a starved runner is slow rather than failing.
    private static readonly TimeSpan Settle = TimeSpan.FromSeconds(60);
    public const string Argument = "--index-rebuilds-checks";
    private const string Billing = "proj-billing";
    private static readonly string Key = Convert.ToBase64String(Enumerable.Range(11, 32).Select(i => (byte)i).ToArray());

    private sealed class TempFolder : IDisposable
    {
        private readonly string root = System.IO.Path.Combine(System.IO.Path.GetTempPath(), "varia-t3b-" + Guid.NewGuid().ToString("N"));
        public string Path { get; }
        public TempFolder() { Path = System.IO.Path.Combine(root, IndexStoreLimits.FolderName); Directory.CreateDirectory(Path); }
        public void Dispose() { try { Directory.Delete(root, recursive: true); } catch { } }
    }

    private sealed class Source(string billing = Billing) : IBigQueryIndexSource
    {
        public Dictionary<string, Dictionary<string, List<Item>>> Projects { get; } = new(StringComparer.Ordinal);
        public Dictionary<string, List<string>> Discovered { get; } = new(StringComparer.Ordinal);
        public Func<string, string, string, CancellationToken, Task<Table?>>? CustomTable;
        public Func<string, string, string, Exception?>? FailTable;
        public int TableCalls, RoutineCalls, ListCalls, DatasetListCalls;

        public void Add(string project, string dataset, params Item[] items)
        {
            if (!Projects.TryGetValue(project, out var ds)) Projects[project] = ds = new(StringComparer.Ordinal);
            ds[dataset] = [.. items];
        }

        public string BillingProject(string connectionId) => billing;
        public string Principal(string connectionId) => "user@example.test";
        public bool Throttled(string connectionId) => false;
        public Exception Map(Exception error, string project, string? permission, CancellationToken token) => error;

        public Task<BigQueryProjectDiscovery> AccessibleProjectsAsync(string connectionId, int maxProjects, CancellationToken token) =>
            Task.FromResult(new BigQueryProjectDiscovery([.. Projects.Keys], Cut: false));

        public async IAsyncEnumerable<BigQueryBulkDataset> BulkAsync(string connectionId, string project, string location, bool definitions, long? cap,
            BigQueryBulkBudget budget, Func<string, string, bool> keep, [System.Runtime.CompilerServices.EnumeratorCancellation] CancellationToken token)
        {
            await Task.CompletedTask;
            yield break;
        }

        public Task<BigQueryDatasetList> DatasetsAsync(string connectionId, string project, CancellationToken token)
        {
            Interlocked.Increment(ref DatasetListCalls);
            var list = Projects.TryGetValue(project, out var ds) ? ds.Keys.Order(StringComparer.Ordinal).ToList() : [];
            return Task.FromResult(new BigQueryDatasetList(list, Cut: false));
        }

        public Task<BigQueryListing> ObjectsAsync(string connectionId, string project, string dataset, CancellationToken token)
        {
            Interlocked.Increment(ref ListCalls);
            var items = Projects.TryGetValue(project, out var ds) && ds.TryGetValue(dataset, out var list) ? list : [];
            var tables = items.Where(i => i.Kind != "ROUTINE").Select(i => new TableList.TablesData
            {
                Type = i.Kind,
                CreationTime = i.Created,
                TableReference = new TableReference { ProjectId = project, DatasetId = dataset, TableId = i.Name }
            }).ToList();
            var routines = items.Where(i => i.Kind == "ROUTINE").Select(i => new Routine
            {
                RoutineType = "SCALAR_FUNCTION",
                CreationTime = i.Created,
                LastModifiedTime = i.Modified ?? i.Created,
                RoutineReference = new RoutineReference { ProjectId = project, DatasetId = dataset, RoutineId = i.Name }
            }).ToList();
            return Task.FromResult(new BigQueryListing(tables, routines, [], Cut: false));
        }

        public async Task<Table> TableAsync(string connectionId, string project, string dataset, string name, CancellationToken token)
        {
            Interlocked.Increment(ref TableCalls);
            if (FailTable?.Invoke(project, dataset, name) is { } fail) throw fail;
            if (CustomTable is { } custom && await custom(project, dataset, name, token) is { } t) return t;
            var item = Projects[project][dataset].First(i => i.Name == name);
            var cols = Enumerable.Range(0, item.Columns)
                .Select(c => new TableFieldSchema { Name = item.ColPrefix + c, Type = "STRING", Mode = "NULLABLE", Description = item.ColDesc }).ToList();
            return new Table
            {
                Type = item.Kind,
                CreationTime = item.Created,
                LastModifiedTime = (ulong)(item.Modified ?? item.Created),
                Description = item.Description,
                View = item.Definition is not null ? new ViewDefinition { Query = item.Definition } : null,
                Schema = new TableSchema { Fields = cols }
            };
        }

        public Task<Routine> RoutineAsync(string connectionId, string project, string dataset, string name, CancellationToken token)
        {
            Interlocked.Increment(ref RoutineCalls);
            var item = Projects[project][dataset].First(i => i.Name == name);
            return Task.FromResult(new Routine
            {
                RoutineType = "SCALAR_FUNCTION",
                CreationTime = item.Created,
                LastModifiedTime = item.Modified ?? item.Created,
                DefinitionBody = item.Definition ?? "x + 1",
                Arguments = []
            });
        }
    }

    private sealed record Item(string Kind, string Name, long Created, int Columns = 3, long? Modified = null, string? Definition = null, string? Description = null, string ColPrefix = "col_", string? ColDesc = null);

    private static ObjectSearchService Session(TempFolder? folder, long memoryBytes = 512L << 20, bool eviction = true)
    {
        var search = new ObjectSearchService(new FreshnessChecks.ProfileHost(), new ObjectIndexLimits { MemoryBytes = memoryBytes, NamesReserveBytes = memoryBytes / 4 });
        search.EvictionEnabled = eviction;
        search.ApplyDelay = TimeSpan.FromMilliseconds(20);
        search.ApplyMaxDelay = TimeSpan.FromMilliseconds(80);
        search.HydrateRetryEvery = TimeSpan.FromMilliseconds(20);
        if (folder is not null)
        {
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder.Path, 128, Key));
            search.Store.WaitAsync(CancellationToken.None).GetAwaiter().GetResult();
        }
        return search;
    }

    private static Task<ObjectIndexResult> Build(ObjectSearchService search, Source source, string id, BigQueryIndexScope? scope = null, bool stale = false, bool definitions = true, bool? missingOnly = null) =>
        search.IndexBigQueryAsync(new ObjectIndexArgs(id, Guid.NewGuid().ToString(), Definitions: definitions, Scope: scope, Stale: stale ? true : null, MissingOnly: missingOnly), source, CancellationToken.None);

    private static Table MakeTable(string name, long created, params string[] cols) =>
        new()
        {
            Type = "TABLE",
            CreationTime = created,
            Schema = new TableSchema { Fields = [.. cols.Select(c => new TableFieldSchema { Name = c, Type = "STRING", Mode = "NULLABLE" })] }
        };

    public static async Task RunAsync(Action<bool, string> check)
    {
        DetailsDigestChecks(check);
        await PartialGuardAndColdRebuildChecksAsync(check);
        await Pass1StubAndNoKnownChecksAsync(check);
        await UnconfirmedAndPutBackTogetherChecksAsync(check);
        await ApplyCoalesceBoundsDroppedAtAndOverlayChecksAsync(check);
        await PendingPass2AndHoldRaceGuardChecksAsync(check);
        await ApplyNoDiskAndMarkedAndBelowAppliedChecksAsync(check);
        await DetailFetchBatch64AndStorelessSanitizeChecksAsync(check);
        await HydrateRoutingCutAndRecreatedChecksAsync(check);
        await Sweep4hColdPartsAndFlagsChecksAsync(check);
        await DetailLookupsLoadColdChildrenChecksAsync(check);
        await CtrlShiftRK14AndD13RelistChecksAsync(check);
        await Round1RegressionChecksAsync(check);
        await Round2RegressionChecksAsync(check);
        await MergeIntegrationRegressionChecksAsync(check);
    }

    // ---- 1. DetailsDigest ----

    private static void DetailsDigestChecks(Action<bool, string> check)
    {
        var d1 = new BigQueryDetail(null, 1_700_000_000_000, "SELECT 1", [new BigQueryColumn("id", false, "INT64", false, "pk")],
            Rows: 100, Bytes: 2048, Partitioning: "DAY(ts)", Clustering: "id", Description: "desc A");
        var d2SameWithDiffDescAndRows = d1 with { Rows = 999999, Bytes = 999999, Modified = 1_700_000_999_000, Description = "desc B" };
        var d3DiffCol = d1 with { Columns = [new BigQueryColumn("id", false, "STRING", false, "pk")] };
        var d4DiffDef = d1 with { Definition = "SELECT 2" };
        var d5Clone = d1 with { Subtype = "clone" };
        var d6Snapshot = d1 with { Subtype = "snapshot" };

        var h1 = BigQueryEntries.DetailsDigest(d1, definitions: true);
        var h2 = BigQueryEntries.DetailsDigest(d2SameWithDiffDescAndRows, definitions: true);
        var h3 = BigQueryEntries.DetailsDigest(d3DiffCol, definitions: true);
        var h4 = BigQueryEntries.DetailsDigest(d4DiffDef, definitions: true);
        var h4NoDef = BigQueryEntries.DetailsDigest(d4DiffDef, definitions: false);
        var h1NoDef = BigQueryEntries.DetailsDigest(d1, definitions: false);
        var h5 = BigQueryEntries.DetailsDigest(d5Clone, definitions: true);
        var h6 = BigQueryEntries.DetailsDigest(d6Snapshot, definitions: true);

        check(h1 != 0 && h1 == h2, "T-3b digest: non-zero and ignores rows/bytes/modified/table description");
        check(h1 != h3 && h1 != h4 && h1 != h5, "T-3b digest: detects column type, definition, and clone subtype changes");
        check(h1 == h6, "T-3b digest: non-clone subtype matches null subtype (same as SameDetails)");
        check(h1NoDef == h4NoDef && h1NoDef != h1, "T-3b digest: definitions=false ignores definition text and differs from definitions=true");

        // Clipping at FactChars and DefinitionChars.
        var longDefA = new string('x', 40) + "AAA";
        var longDefB = new string('x', 40) + "BBB";
        var clippedA = BigQueryEntries.DetailsDigest(d1 with { Definition = longDefA }, definitions: true, definitionChars: 40);
        var clippedB = BigQueryEntries.DetailsDigest(d1 with { Definition = longDefB }, definitions: true, definitionChars: 40);
        check(clippedA == clippedB, "T-3b digest: clips definition to DefinitionChars before hashing");

        // DigestUnchanged flag gating.
        var pool = new StringPool(new IndexBudget(64L << 20));
        var entry = new BigQueryEntry("bqTable", "bqTables", null, "t1", 1000, null, Detail: d1);
        var reader = new BigQueryReader(new ObjectIndexLimits { MemoryBytes = 64L << 20, NamesReserveBytes = 16L << 20 }, pool, null, 0, 0);
        var built = reader.Read(Billing, "ds", [entry], children: true, definitions: true)!;
        var fact = built.Facts!.Of(1)!.Value; // 0 is bqDataset, 1 is t1
        check(BigQueryEntries.DigestUnchanged(built, fact, fact.Digest, definitions: true), "T-3b digest: DigestUnchanged true for whole detailed object");
        check(!BigQueryEntries.DigestUnchanged(built, fact, fact.Digest, definitions: false), "T-3b digest: DigestUnchanged false when definitions setting differs");
        check(!BigQueryEntries.DigestUnchanged(built, fact with { Unconfirmed = true }, fact.Digest, definitions: true), "T-3b digest: DigestUnchanged false when Unconfirmed");
        check(!BigQueryEntries.DigestUnchanged(built, fact with { Stale = true }, fact.Digest, definitions: true), "T-3b digest: DigestUnchanged false when Stale");
        check(!BigQueryEntries.DigestUnchanged(built, fact with { Whole = false }, fact.Digest, definitions: true), "T-3b digest: DigestUnchanged false when !Whole");
        built.ChildrenLeftOut = true;
        check(!BigQueryEntries.DigestUnchanged(built, fact, fact.Digest, definitions: true), "T-3b digest: DigestUnchanged false when ChildrenLeftOut");
    }

    // ---- 2. Partial-unit guard & cold-part loading before rebuilds ----

    private static async Task PartialGuardAndColdRebuildChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales",
            new Item("TABLE", "orders", 1000, Columns: 3),
            new Item("TABLE", "customers", 1000, Columns: 2));

        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        var index = search.IndexOf(id)!;
        var unit = index.Get(Billing + "\u0001sales")!;
        check(unit.FullyHot, "T-3b partial-guard: initial built dataset is FullyHot");

        // Evict Children so unit is partial.
        index.Evict(unit, IndexLedgerTier.Children);
        check(!unit.FullyHot && !unit.IsHot(IndexLedgerTier.Children), "T-3b partial-guard: Children evicted to cold");

        // EnsureNotPartialForRebuild MUST throw on partial unit!
        var threw = false;
        try { ObjectSearchService.EnsureNotPartialForRebuild(unit, "test"); }
        catch (InvalidOperationException) { threw = true; }
        check(threw, "T-3b partial-guard: EnsureNotPartialForRebuild throws on unit with cold Children");

        // Now add a new table so Pass 1 sees a change and must load cold Children before Known!
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "invoices", 2000, Columns: 2));
        var beforeTableCalls = source.TableCalls;
        await Build(search, source, id);
        await search.Store.Idle();
        var afterUnit = index.Get(Billing + "\u0001sales")!;
        // Only the 1 new table ("invoices") was fetched via TableAsync (orders & customers carried after loading cold Children!).
        check(source.TableCalls == beforeTableCalls + 1 && afterUnit.FullyHot && afterUnit.Table.Count > 3,
            $"T-3b cold-rebuild: BigQuery changed listing loads cold parts first and only fetches new table (calls={source.TableCalls - beforeTableCalls})");

        // Whole-read fallback when disk copy is gone and Children are cold (cannot make hot -> falls back to whole read, never rebuilds partial).
        index.Evict(afterUnit, IndexLedgerTier.Children);
        afterUnit.MarkDiskGone(IndexLeftOutCause.DiskSpace);
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "shipments", 3000, Columns: 2));
        var fallbackReason = "";
        search.RebuildFallbackForChecks = (_, reason) => fallbackReason = reason;
        var beforeFallbackCalls = source.TableCalls;
        await Build(search, source, id);
        search.RebuildFallbackForChecks = null;
        // All 4 tables must be fetched whole because cold parts couldn't be loaded!
        check(fallbackReason == "disk-gone" && source.TableCalls == beforeFallbackCalls + 4,
            $"T-3b cold-rebuild: unreachable cold parts fall back to whole read (reason={fallbackReason}, calls={source.TableCalls - beforeFallbackCalls})");
    }

    // ---- 3. Pass 1 stub/Names decisions without calling Known ----

    private static async Task Pass1StubAndNoKnownChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales",
            new Item("TABLE", "orders", 1000, Columns: 3),
            new Item("VIEW", "v_orders", 1000, Columns: 2, Definition: "SELECT 1"));

        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        var index = search.IndexOf(id)!;
        var unit = index.Get(Billing + "\u0001sales")!;
        // Evict Children & Names so only Stub remains hot!
        index.Evict(unit, IndexLedgerTier.Children);
        index.Evict(unit, IndexLedgerTier.Names);
        check(unit.StubOnly && unit.Stub.AllWhole, "T-3b pass1-stub: unit evicted to stub-only with AllWhole=true");

        var knownBefore = KnownCalls();
        var tableBefore = source.TableCalls;
        await Build(search, source, id);
        var knownDelta = KnownCalls() - knownBefore;
        var tableDelta = source.TableCalls - tableBefore;
        var stillUnit = index.Get(Billing + "\u0001sales")!;
        check(knownDelta == 0 && tableDelta == 0 && stillUnit.StubOnly,
            $"T-3b pass1-stub: unchanged Pass 1 decides from stub without calling Known or loading cold parts (known={knownDelta}, tables={tableDelta}, stubOnly={stillUnit.StubOnly})");

        // Definitions setting mismatch -> treated as changed (not unchanged)!
        var knownBeforeChange = KnownCalls();
        await Build(search, source, id, definitions: false);
        await search.Store.Idle();
        var noDefsUnit = index.Get(Billing + "\u0001sales")!;
        check(noDefsUnit.DefinitionsLeftOut && KnownCalls() > knownBeforeChange,
            $"T-3b pass1-stub: definitions setting change causes rebuild instead of unchanged, and the check's count of Known sees it (known={KnownCalls() - knownBeforeChange})");

        // Restore with definitions=true, then verify droppedAt > 0 forces changed even with identical listing!
        await Build(search, source, id, definitions: true);
        await search.Store.Idle();
        var scope = index.Sink!.Scope;
        var dropNum = search.Store.NextFetchNumber();
        search.Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, Billing, "sales", dropNum);
        var callsBeforeDrop = source.TableCalls;
        await Build(search, source, id, definitions: true);
        await search.Store.Idle();
        check(source.TableCalls > callsBeforeDrop && search.Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, index.Get(Billing + "\u0001sales")!) == 0,
            "T-3b pass1-stub: droppedAt > 0 forces pass 2 re-read and clears droppedAt upon commit");
    }

    // ---- 4. Unconfirmed & PutBack on ONE dataset through rebuild AND reload from stub ----

    private static async Task UnconfirmedAndPutBackTogetherChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        // Construct one dataset with TWO tables: t_unconf (Unconfirmed from failed get) and t_putback (Unconfirmed + PutBack from Hold).
        // Verify BOTH flags survive: (1) BigQueryFacts serialization to disk & reload from stub, and (2) Pass 1/2 behavior.
        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        var scope = IndexStoreScope.BigQuery("user@example.test")!;
        var index = search.IndexForChecks(id, scope);

        var d1 = new BigQueryDetail(null, 1000, null, [new BigQueryColumn("c1", false, "STRING", true, null)], Rows: 10, Bytes: 100,
            Created: 1000, DetailFetch: search.Store.NextFetchNumber(), Unconfirmed: true, PutBack: false);
        var d2 = new BigQueryDetail(null, 1000, null, [new BigQueryColumn("c2", false, "STRING", true, null)], Rows: 20, Bytes: 200,
            Created: 1000, DetailFetch: search.Store.NextFetchNumber(), Unconfirmed: true, PutBack: true);
        var entries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, "t_unconf", 1000, null, Detail: d1, Unconfirmed: true, PutBack: false),
            new("bqTable", "bqTables", null, "t_putback", 1000, null, Detail: d2, Unconfirmed: true, PutBack: true)
        };
        var reader = new BigQueryReader(search.Limits, search.Pool, null, 0, 0);
        // Build through a connection-owned pool by creating via source build + failed get!
        var source = new Source();
        source.Add(Billing, "mixed",
            new Item("TABLE", "t_unconf", 1000, Columns: 2),
            new Item("TABLE", "t_putback", 1000, Columns: 2));

        // First build whole so both exist with details.
        await Build(search, source, id);
        await search.Store.Idle();

        // Now modify t_unconf (simulate failed get -> Unconfirmed without PutBack) AND verify stub + flags!
        source.Projects[Billing]["mixed"] =
        [
            new Item("TABLE", "t_unconf", 2000, Columns: 2),
            new Item("TABLE", "t_putback", 1000, Columns: 2)
        ];
        source.FailTable = (_, _, name) => name == "t_unconf" ? new RequestException("QUOTA", "Throttled") : null;
        await Build(search, source, id);
        await search.Store.Idle();
        var mixed = search.IndexOf(id)!.Get(Billing + "\u0001mixed")!;
        var unconfFact = mixed.Facts!.Of(1)!.Value;
        check(unconfFact.Unconfirmed && !unconfFact.PutBack && !mixed.Stub.AllWhole && !mixed.Stub.RoomGatedWhole,
            "T-3b flags: failed get sets Unconfirmed without PutBack, and Stub is neither AllWhole nor RoomGatedWhole");

        // Now also encode a dataset holding BOTH Unconfirmed (alone) and PutBack (+Unconfirmed) through IndexUnitCodec & reload from stub!
        var codecBuilt = reader.Read(Billing, "mixed_flags", entries, children: true, definitions: true)!;
        codecBuilt.NeededBytes = 4096;
        codecBuilt.RefreshStub();
        var fUnconf = codecBuilt.Facts!.Of(1)!.Value;
        var fPutBack = codecBuilt.Facts!.Of(2)!.Value;
        check(fUnconf.Unconfirmed && !fUnconf.PutBack && fPutBack.Unconfirmed && fPutBack.PutBack,
            "T-3b flags: one dataset holds both Unconfirmed-only and PutBack+Unconfirmed entries");
        check(!codecBuilt.Stub.AllWhole && !codecBuilt.Stub.RoomGatedWhole,
            "T-3b flags: dataset with both Unconfirmed-only and PutBack is NOT RoomGatedWhole (failed get retries without room gate)");

        // Round-trip through IndexStore -> evict to stub -> reload via LoadPartAsync!
        index.Put(codecBuilt);
        await search.Store.Idle();
        index.Evict(codecBuilt, IndexLedgerTier.Children);
        index.Evict(codecBuilt, IndexLedgerTier.Names);
        check(codecBuilt.StubOnly, "T-3b flags: mixed_flags unit evicted to stub-only");
        var loadOutcome = await search.LoadPartAsync(id, codecBuilt.Key, IndexLedgerTier.Names | IndexLedgerTier.Children);
        var reloaded = index.Get(codecBuilt.Key)!;
        var rf1 = reloaded.Facts!.Of(1)!.Value;
        var rf2 = reloaded.Facts!.Of(2)!.Value;
        check(loadOutcome is PartLoadOutcome.Attached or PartLoadOutcome.Adopted
            && rf1.Unconfirmed && !rf1.PutBack && rf2.Unconfirmed && rf2.PutBack,
            "T-3b flags: both Unconfirmed and PutBack survive disk round-trip and reload from stub");

        // Failed get retries a second time (still fails -> still Unconfirmed), then succeeds -> clears Unconfirmed!
        var callsBeforeFail2 = source.TableCalls;
        await Build(search, source, id);
        var afterFail2 = search.IndexOf(id)!.Get(Billing + "\u0001mixed")!.Facts!.Of(1)!.Value;
        check(source.TableCalls > callsBeforeFail2 && afterFail2.Unconfirmed,
            "T-3b flags: failed get retries without room gate and stays Unconfirmed on second failure");
        source.FailTable = null;
        await Build(search, source, id);
        await search.Store.Idle();
        var afterOk = search.IndexOf(id)!.Get(Billing + "\u0001mixed")!;
        var okFact = afterOk.Facts!.Of(1)!.Value;
        check(!okFact.Unconfirmed && !okFact.PutBack && afterOk.Stub.AllWhole,
            "T-3b flags: succeeding get clears Unconfirmed and restores Stub.AllWhole");

        // Dataset holding ONLY PutBack (+NeededBytes > Memory/2) IS RoomGatedWhole and stays unchanged in Pass 1!
        var putBackOnly = new BigQueryEntry("bqTable", "bqTables", null, "t_putback", 1000, null, Detail: d2, Unconfirmed: true, PutBack: true);
        var pbUnit = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "pb_only", [putBackOnly], children: true, definitions: true)!;
        try
        {
            pbUnit.NeededBytes = search.Limits.MemoryBytes; // > limit/2 -> waits for room
            pbUnit.RefreshStub();
            check(!pbUnit.Stub.AllWhole && pbUnit.Stub.RoomGatedWhole,
                "T-3b flags: PutBack-only unit sets RoomGatedWhole=true (waits for room)");
        }
        finally
        {
            index.Abandon(pbUnit);
        }
    }

    // ---- 5. Off-request-path Apply: coalescing, bounds, droppedAt, overlay ----

    private static async Task ApplyCoalesceBoundsDroppedAtAndOverlayChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales",
            new Item("TABLE", "orders", 1000, Columns: 2),
            new Item("TABLE", "items", 1000, Columns: 2));

        using var search = Session(folder);
        search.ApplyDelay = Hold; // Hold timer so we observe overlay BEFORE Apply runs!
        search.ApplyMaxDelay = Hold;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        // Evict Children so Apply must load cold parts off the request path!
        var index = search.IndexOf(id)!;
        var sales = index.Get(Billing + "\u0001sales")!;
        index.Evict(sales, IndexLedgerTier.Children);

        // Queue TWO property reads on the same dataset: both return immediately (coalesced) and expose overlay!
        // Two pending details and no refresh yet prove nothing was rebuilt on the request path; a wall-clock bound would only
        // measure the runner.
        search.TableRead(id, Billing, "sales", "orders", MakeTable("orders", 1000, "col_0", "col_1", "overlay_col"));
        search.TableRead(id, Billing, "sales", "items", MakeTable("items", 1000, "col_0", "col_1", "item_extra"));
        check(search.PendingDetailsCount == 2 && search.BigQueryRefreshes.Refreshed == 0,
            "T-3b Apply: TableRead queues off the request path without synchronous rebuild");

        // Overlay answers EditorLookup (3-part hover/columns) immediately; TryGetPendingDetail is a check's view of it (Properties
        // does not read the overlay).
        var lookup = search.LookupBigQuery(id, Billing);
        var answer = EditorLookup.Answer(lookup, new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales", "orders"])]));
        var pendingDetail = search.TryGetPendingDetail(id, Billing, "sales", "bqTable", "orders");
        check(answer.Answers[0].Items.Any(i => i.Name == "overlay_col") && pendingDetail is not null,
            "T-3b Apply: pending overlay answers EditorLookup and TryGetPendingDetail before Apply commits");

        // Flush coalesced Apply: loads cold parts, merges BOTH objects in ONE save, drops pending queue!
        var savedBefore = search.Store.Counts.Saved;
        await search.FlushPendingApplyAsync();
        await search.Store.Idle();
        check(search.PendingDetailsCount == 0 && search.BigQueryRefreshes.Refreshed == 1 && search.Store.Counts.Saved == savedBefore + 1,
            $"T-3b Apply: coalesced job merges 2 objects in 1 save after loading cold parts (refreshed={search.BigQueryRefreshes.Refreshed}, saves={search.Store.Counts.Saved - savedBefore})");

        // Verify persisted on disk after Apply!
        var lookupAfter = search.LookupBigQuery(id, Billing);
        var answerAfter = EditorLookup.Answer(lookupAfter, new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales", "orders"])]));
        check(answerAfter.Answers[0].Items.Any(i => i.Name == "overlay_col"),
            "T-3b Apply: committed columns are present in held index after overlay clears");

        // Service-wide pending bound drops oldest non-hydrate details and raises droppedAt, NEVER dropping hydrate!
        search.MaxPendingObjects = 3;
        search.MaxPendingHydrateObjects = 2;
        var scope = index.Sink!.Scope;
        // Enqueue 1 hydrate (new table not yet listed) + 3 non-hydrate -> non-hydrate oldest dropped (hydrate preserved!), droppedAt raised!
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "new_hyd_tbl", 1000, Columns: 3));
        await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new LanguageHydrateTarget(Billing, "sales", "new_hyd_tbl", "table")]), source, CancellationToken.None);
        search.TableRead(id, Billing, "sales", "t_a", MakeTable("t_a", 1000, "x"));
        search.TableRead(id, Billing, "sales", "t_b", MakeTable("t_b", 1000, "y"));
        search.TableRead(id, Billing, "sales", "t_c", MakeTable("t_c", 1000, "z"));
        var slotDropped = search.Store.GetSlotDroppedAt(scope, IndexUnitKind.Dataset, Billing, "sales");
        check(search.PendingDetailsCount <= 3 && search.PendingHydrateCount >= 1 && search.PendingDetailsDropped >= 1 && slotDropped > 0,
            $"T-3b Apply bounds: service bound drops non-hydrate raising droppedAt ({slotDropped}) while preserving hydrate (hyd={search.PendingHydrateCount})");

        // Hydrate's own bound drops oldest hydrate detail raising droppedAt and sending NO evicted!
        var evictedCount = 0;
        search.HydratedEvicted = (_, _, _) => Interlocked.Increment(ref evictedCount);
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "h1", 1000, Columns: 2));
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "h2", 1000, Columns: 2));
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "h3", 1000, Columns: 2));
        await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new(Billing, "sales", "h1", "table"), new(Billing, "sales", "h2", "table"), new(Billing, "sales", "h3", "table")]), source, CancellationToken.None);
        check(search.PendingHydrateCount <= 2 && evictedCount == 0,
            $"T-3b Apply bounds: hydrate's own bound caps at 2 without emitting evicted (hyd={search.PendingHydrateCount}, evicted={evictedCount})");
    }

    // ---- 6. pendingPass2 merge & Hold ChangeStamp race guard ----

    private static async Task PendingPass2AndHoldRaceGuardChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", 1000, Columns: 2));

        using var search = Session(folder);
        search.ApplyDelay = TimeSpan.FromMilliseconds(10);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        // Simulate a concurrent detail moving onto a held copy between pre-read merge and Put (ChangeStamp race):
        var unit = search.IndexOf(id)!.Get(Billing + "\u0001sales")!;
        var stampBefore = unit.ChangeStamp;
        var movedFetch = search.Store.NextFetchNumber();
        var movedDetail = new BigQueryDetail(null, 1000, null, [new BigQueryColumn("raced_col", false, "STRING", true, null)], Rows: 1, Bytes: 10,
            Created: 1000, DetailFetch: movedFetch);
        unit.RecordMovedDetail("bqTable", "orders", movedDetail);
        check(unit.ChangeStamp > stampBefore && unit.SnapshotMovedDetails().Count == 1,
            "T-3b Hold race: RecordMovedDetail bumps ChangeStamp and captures moved detail");

        // Trigger a scoped rebuild with an older detail fetch; Hold merges movedDetail before BigQueryReader.Read so raced_col is preserved!
        source.Projects[Billing]["sales"] = [new Item("TABLE", "orders", 1000, Columns: 2)];
        // Ensure movedDetail has higher DetailFetch than the scoped build's pass-2 batch fetch by recording it during CustomTable!
        var racedFetch = 0L;
        source.CustomTable = (_, _, _, _) =>
        {
            var cur = search.IndexOf(id)!.Get(Billing + "\u0001sales");
            racedFetch = search.Store.NextFetchNumber() + 50;
            var racedDetail = new BigQueryDetail(null, 1000, null, [new BigQueryColumn("raced_col", false, "STRING", true, null)], Rows: 1, Bytes: 10,
                Created: 1000, DetailFetch: racedFetch);
            cur?.RecordMovedDetail("bqTable", "orders", racedDetail);
            return Task.FromResult<Table?>(MakeTable("orders", 1000, "col_0", "col_1"));
        };
        await Build(search, source, id, scope: new(Billing, "sales"));
        await search.Store.Idle();
        source.CustomTable = null;
        var afterRaceLookup = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales", "orders"])]));
        check(afterRaceLookup.Answers[0].Items.Any(i => i.Name == "raced_col"),
            "T-3b Hold race: detail moved onto held copy during DetailAsync/Hold survives into built unit");

        // Also check Apply waits out running build using condition-based synchronization (no fixed sleeps)!
        var buildStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var applyEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var releaseBuild = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        source.CustomTable = async (_, _, _, tok) =>
        {
            buildStarted.TrySetResult();
            await releaseBuild.Task.WaitAsync(tok);
            return MakeTable("orders", 1000, "col_0", "col_1");
        };
        var buildTask = Build(search, source, id, scope: new(Billing, "sales"));
        await buildStarted.Task.WaitAsync(Settle);
        var applyRanDuringBuild = false;
        search.BeforeApplyJobForChecks = (_, _) =>
        {
            applyEntered.TrySetResult();
            return Task.CompletedTask;
        };
        search.AfterApplyJobForChecks = (_, _, outcome) =>
        {
            if (!releaseBuild.Task.IsCompleted && outcome == "committed") applyRanDuringBuild = true;
        };
        search.TableRead(id, Billing, "sales", "orders", MakeTable("orders", 1000, "col_0", "col_1", "after_build_col"));
        await applyEntered.Task.WaitAsync(Settle);
        check(!applyRanDuringBuild, "T-3b Apply: waits out running build before committing");
        releaseBuild.SetResult();
        source.CustomTable = null;
        await buildTask;
        await search.FlushPendingApplyAsync();
        await search.Store.Idle();
        var lookup = search.LookupBigQuery(id, Billing);
        var ans = EditorLookup.Answer(lookup, new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales", "orders"])]));
        check(ans.Answers[0].Items.Any(i => i.Name == "after_build_col"),
            "T-3b Apply: runs once build finishes and persists queued detail");
    }

    // ---- 7. No-disk-copy Apply across 2 connections, DDL-marked pending, MergeBelowApplied ----

    private static async Task ApplyNoDiskAndMarkedAndBelowAppliedChecksAsync(Action<bool, string> check)
    {
        // (a) Store OFF (no disk copy): Apply updates two connections of the same scope without nested State.Gates!
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", 1000, Columns: 2));
        using (var noStore = Session(folder: null))
        {
            var id1 = Guid.NewGuid().ToString();
            var id2 = Guid.NewGuid().ToString();
            await Build(noStore, source, id1);
            await Build(noStore, source, id2);
            noStore.TableRead(id1, Billing, "sales", "orders", MakeTable("orders", 1000, "col_0", "col_1", "shared_col"));
            await noStore.FlushPendingApplyAsync();
            var a1 = EditorLookup.Answer(noStore.LookupBigQuery(id1, Billing), new LanguageLookupArgs(id1, [new([Billing, "sales", "orders"])]));
            var a2 = EditorLookup.Answer(noStore.LookupBigQuery(id2, Billing), new LanguageLookupArgs(id2, [new([Billing, "sales", "orders"])]));
            check(a1.Answers[0].Items.Any(i => i.Name == "shared_col") && a2.Answers[0].Items.Any(i => i.Name == "shared_col"),
                "T-3b Apply no-disk: updates every hot copy of the scope across connections");
        }

        // (b) DDL-marked dataset drops pending details <= mark (hydrate included, no evicted) and keeps > mark waiting for listing!
        using var folder = new TempFolder();
        using var search = Session(folder);
        search.ApplyDelay = search.ApplyMaxDelay = Hold;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();
        var evicted = 0;
        search.HydratedEvicted = (_, _, _) => Interlocked.Increment(ref evicted);
        source.Projects[Billing]["sales"].Add(new Item("TABLE", "orders_new_mark", 1000, Columns: 4));
        await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new(Billing, "sales", "orders_new_mark", "table")]), source, CancellationToken.None);
        check(search.PendingHydrateCount == 1, "T-3b marked: hydrate detail queued before DDL mark");
        var scope = search.IndexOf(id)!.Sink!.Scope;
        search.Store.MarkStale(scope, Billing, "sales");
        await search.Store.Idle();
        check(search.PendingHydrateCount == 0 && evicted == 0,
            "T-3b marked: DDL mark drops pending details fetched at/before mark (hydrate included, no evicted)");
    }

    // ---- 8. detailFetch per batch of 64 & store-less pre-adopt sanitize to 0 ----

    private static async Task DetailFetchBatch64AndStorelessSanitizeChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "many", [.. Enumerable.Range(0, 70).Select(i => new Item("TABLE", $"t_{i:D3}", 1000 + i, Columns: 1))]);

        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        var unit = search.IndexOf(id)!.Get(Billing + "\u0001many")!;
        var fetches = new HashSet<long>();
        var slots = unit.Facts!.Slots;
        for (var i = 0; i < slots.Length; i++)
            if (slots[i].DetailFetch > 0) fetches.Add(slots[i].DetailFetch);
        check(fetches.Count == 2, $"T-3b detailFetch: 70 objects in pass 2 use 2 batch-of-64 fetch numbers (got {fetches.Count})");

        // Pre-configure store-less fetch numbers are zeroed on first save after store configure!
        using var folder2 = new TempFolder();
        using var lateStore = Session(folder: null);
        var id2 = Guid.NewGuid().ToString();
        await Build(lateStore, source, id2);
        var preUnit = lateStore.IndexOf(id2)!.Get(Billing + "\u0001many")!;
        var hadNonZeroBefore = preUnit.Facts!.Slots.ToArray().Any(s => s.DetailFetch > 0);
        lateStore.Store.Configure(new IndexStoreConfigureArgs("encrypted", folder2.Path, 128, Key));
        await lateStore.Store.WaitAsync(CancellationToken.None);
        await lateStore.Store.Idle();
        // Verify sanitized facts helper zeros pre-store numbers.
        var sanitized = lateStore.Store.SanitizeFactsForSave(preUnit.Facts, preUnit.Table)!;
        var allZeroAfter = sanitized.Slots.ToArray().All(s => s.DetailFetch == 0);
        check(hadNonZeroBefore && lateStore.Store.Db.Counter.HasAdoptedStore && allZeroAfter,
            "T-3b detailFetch: pre-configure store-less fetch numbers are zeroed when saving to newly configured store");
    }

    // ---- 9. language.hydrate routing: tracked, stub-only, external, ChildrenLeftOut cut, re-created table ----

    private static async Task HydrateRoutingCutAndRecreatedChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales",
            new Item("TABLE", "orders", 1000, Columns: 3),
            new Item("TABLE", "customers", 1000, Columns: 2));

        using var search = Session(folder);
        search.ApplyDelay = search.ApplyMaxDelay = Hold;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();
        source.Add("ext-proj", "ext_ds", new Item("TABLE", "ext_tbl", 1000, Columns: 2));

        var index = search.IndexOf(id)!;
        var sales = index.Get(Billing + "\u0001sales")!;

        // (a) Stub-only dataset: hydrate goes through pending overlay & Apply into the real dataset (NEVER HydratedOnlyDatasets)!
        index.Evict(sales, IndexLedgerTier.Children);
        index.Evict(sales, IndexLedgerTier.Names);
        source.Projects[Billing]["sales"] =
        [
            new Item("TABLE", "orders", 1000, Columns: 4, ColPrefix: "stub_col_"),
            new Item("TABLE", "customers", 1000, Columns: 2)
        ];
        var hStub = await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new(Billing, "sales", "orders", "table")]), source, CancellationToken.None);
        check(hStub.Outcomes[0].Status == "hydrated" && !search.LookupBigQuery(id, Billing).IsHydratedOnly(Billing, "sales"),
            "T-3b hydrate: stub-only dataset routes through pending overlay, never HydratedOnlyDatasets");
        await search.FlushPendingApplyAsync();
        await search.Store.Idle();
        var afterStubAns = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "sales", "orders"])]));
        check(afterStubAns.Answers[0].Items.Any(i => i.Name == "stub_col_3") && !search.LookupBigQuery(id, Billing).IsHydratedOnly(Billing, "sales"),
            "T-3b hydrate: Apply merges hydrated table into real dataset from stub");

        // (b) External/unindexed dataset keeps direct HydratedOnlyDatasets path!
        var hExt = await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new("ext-proj", "ext_ds", "ext_tbl", "table", AllowExternal: true)]), source, CancellationToken.None);
        check(hExt.Outcomes[0].Status == "hydrated" && search.LookupBigQuery(id, Billing).IsHydratedOnly("ext-proj", "ext_ds"),
            "T-3b hydrate: external/unindexed dataset keeps direct HydratedOnlyDatasets path");

        // (c) ChildrenLeftOut cut dataset: hydrate stays kept in overlay, hover/3-part shows columns, other objects stay partial!
        var cutSales = index.Get(Billing + "\u0001sales")!;
        cutSales.ChildrenLeftOut = true;
        cutSales.RefreshStub();
        source.Projects[Billing]["sales"] =
        [
            new Item("TABLE", "orders", 1000, Columns: 2, ColPrefix: "cut_col_"),
            new Item("TABLE", "customers", 1000, Columns: 2)
        ];
        var hCut = await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new(Billing, "sales", "orders", "table")]), source, CancellationToken.None);
        await search.FlushPendingApplyAsync();
        var cutLookup = search.LookupBigQuery(id, Billing);
        var cutOrders = EditorLookup.Answer(cutLookup, new LanguageLookupArgs(id, [new([Billing, "sales", "orders"])]));
        var cutCustomers = EditorLookup.Answer(cutLookup, new LanguageLookupArgs(id, [new([Billing, "sales", "customers"])]));
        check(hCut.Outcomes[0].Status == "hydrated" && search.PendingHydrateCount == 1
            && cutOrders.Answers[0].Object?.Detailed == true && cutOrders.Answers[0].Items.Any(i => i.Name == "cut_col_0")
            && cutCustomers.Answers[0].Object?.Detailed == false,
            "T-3b hydrate cut-unit: hydrated table stays kept in overlay and answers hover/columns while other tables stay cut");

        // (d) Re-created table (Created > held.Created): stays in overlay, marks Relist, emits no evicted!
        cutSales.ChildrenLeftOut = false;
        cutSales.RefreshStub();
        await search.FlushPendingApplyAsync();
        // Evict to stub-only so HydrateOneAsync fetches the re-created table rather than returning cached!
        index.Evict(index.Get(Billing + "\u0001sales")!, IndexLedgerTier.Children);
        index.Evict(index.Get(Billing + "\u0001sales")!, IndexLedgerTier.Names);
        var evictedOnRecreate = 0;
        search.HydratedEvicted = (_, _, _) => Interlocked.Increment(ref evictedOnRecreate);
        source.Projects[Billing]["sales"] =
        [
            new Item("TABLE", "orders", 9_999_000, Columns: 2, ColPrefix: "recreated_col_"),
            new Item("TABLE", "customers", 1000, Columns: 2)
        ];
        var applyOutcome = "";
        search.AfterApplyJobForChecks = (_, _, o) => applyOutcome = o;
        await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new(Billing, "sales", "orders", "table")]), source, CancellationToken.None);
        await search.FlushPendingApplyAsync();
        search.AfterApplyJobForChecks = null;
        var recAns = await search.LookupBigQueryAsync(
            new LanguageLookupArgs(id, [new([Billing, "sales", "orders"])], Wait: true),
            Billing, search.HoverWaitBudget, CancellationToken.None);
        var scopeCheck = index.Sink?.Scope;
        var foundUnit = scopeCheck is not null ? search.Store.Find(scopeCheck, IndexUnitKind.Dataset, Billing, "sales") : null;
        check(search.PendingHydrateCount >= 1 && search.RelistOf(id).Contains((Billing, "sales")) && evictedOnRecreate == 0
            && recAns.Answers[0].Items.Any(i => i.Name == "recreated_col_0"),
            $"T-3b hydrate recreated: newer creation time stays in overlay, marks Relist, emits no evicted (outcome={applyOutcome}, saves={search.Store.Saves}, found={foundUnit is not null}, stubOnly={index.Get(Billing + "\u0001sales")?.StubOnly}, hyd={search.PendingHydrateCount}, relist={search.RelistOf(id).Count}, evicted={evictedOnRecreate}, items={recAns.Answers[0].Items.Count})");
    }

    // ---- 10. 4 h background re-read on Names/facts only ----

    private static async Task Sweep4hColdPartsAndFlagsChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales",
            new Item("TABLE", "orders", 1000, Columns: 2),
            new Item("TABLE", "customers", 1000, Columns: 2));

        using var search = Session(folder);
        search.SweepPace = TimeSpan.Zero;
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        // Evict Children so dataset has cold Children; unchanged 4 h pass MUST NOT load cold parts or call Known!
        var index = search.IndexOf(id)!;
        var unit = index.Get(Billing + "\u0001sales")!;
        index.Evict(unit, IndexLedgerTier.Children);
        var knownBefore = KnownCalls();
        var rewritesBefore = search.BigQueryRefreshes.SweepRewrites;
        await search.SweepDatasetForTestsAsync(id, Billing, "sales", source, CancellationToken.None);
        var knownAfter = KnownCalls();
        check(!unit.IsHot(IndexLedgerTier.Children) && knownAfter == knownBefore && search.BigQueryRefreshes.SweepRewrites == rewritesBefore,
            $"T-3b 4h-sweep: unchanged digest leaves Children cold without calling Known (hot={unit.IsHot(IndexLedgerTier.Children)}, known={knownAfter - knownBefore})");

        // Now change a column in place (same creation time) AND raise droppedAt: 4 h pass loads cold parts, applies directly under turn, clears droppedAt!
        source.Projects[Billing]["sales"] =
        [
            new Item("TABLE", "orders", 1000, Columns: 3, ColPrefix: "swept_col_"),
            new Item("TABLE", "customers", 1000, Columns: 2)
        ];
        var scope = index.Sink!.Scope;
        search.Store.RaiseDroppedAt(scope, IndexUnitKind.Dataset, Billing, "sales", search.Store.NextFetchNumber());
        var knownBeforeChanged = KnownCalls();
        await search.SweepDatasetForTestsAsync(id, Billing, "sales", source, CancellationToken.None);
        await search.Store.Idle();
        var afterUnit = index.Get(Billing + "\u0001sales")!;
        var ans = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "sales", "orders"])]));
        check(search.BigQueryRefreshes.SweepRewrites == rewritesBefore + 1
            && ans.Answers[0].Items.Any(i => i.Name == "swept_col_2")
            && search.Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, afterUnit) == 0
            && KnownCalls() > knownBeforeChanged,
            $"T-3b 4h-sweep: changed digest loads cold parts, applies directly under turn, clears droppedAt, and the check's count of Known sees it (known={KnownCalls() - knownBeforeChanged})");
    }

    // ---- 11. Requests with details load cold Children ----

    private static async Task DetailLookupsLoadColdChildrenChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "sales", new Item("TABLE", "orders", 1000, Columns: 2, Description: "Orders table desc"));

        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        var index = search.IndexOf(id)!;
        var unit = index.Get(Billing + "\u0001sales")!;
        index.Evict(unit, IndexLedgerTier.Children);
        check(!unit.IsHot(IndexLedgerTier.Children), "T-3b detail-lookup: Children evicted before lookup");

        // 2-part request with details: true loads Children so Description is returned!
        var req2 = new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales"], Details: true)], Wait: true);
        var res2 = await search.LookupBigQueryAsync(req2, Billing, search.HoverWaitBudget, CancellationToken.None);
        check(unit.IsHot(IndexLedgerTier.Children) && res2.Answers[0].Items.Any(i => i.Name == "orders" && i.Description == "Orders table desc"),
            "T-3b detail-lookup: BigQuery 2-part with details=true loads cold Children and returns description");

        // Evict Children again; 3-part request loads Children so columns are returned!
        index.Evict(unit, IndexLedgerTier.Children);
        var req3 = new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales", "orders"])], Wait: true);
        var res3 = await search.LookupBigQueryAsync(req3, Billing, search.HoverWaitBudget, CancellationToken.None);
        check(unit.IsHot(IndexLedgerTier.Children) && res3.Answers[0].Items.Count == 2,
            "T-3b detail-lookup: BigQuery 3-part loads cold Children and returns columns");
    }

    // ---- 12. Ctrl+Shift+R with cold parts (K14) & whole-project marks with Relist (D13) ----

    private static async Task CtrlShiftRK14AndD13RelistChecksAsync(Action<bool, string> check)
    {
        using var folder = new TempFolder();
        var source = new Source();
        source.Add(Billing, "ds1", new Item("TABLE", "t1", 1000, Columns: 2));
        source.Add(Billing, "ds2", new Item("TABLE", "t2", 1000, Columns: 2));

        using var search = Session(folder);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        var index = search.IndexOf(id)!;
        var scope = index.Sink!.Scope;
        var ds1 = index.Get(Billing + "\u0001ds1")!;
        var ds2 = index.Get(Billing + "\u0001ds2")!;
        index.Evict(ds1, IndexLedgerTier.Children);
        index.Evict(ds2, IndexLedgerTier.Children);
        index.Evict(ds2, IndexLedgerTier.Names);

        // D13: MarkProjectStale keeps stored rows & cold parts; stale-only build runs Spread -> Relist, unchanged ds1/ds2 skip details!
        search.MarkProjectStale(id, Billing);
        await search.Store.Idle();
        check(search.Store.Find(scope, IndexUnitKind.Dataset, Billing, "ds1") is not null
            && search.Store.Find(scope, IndexUnitKind.Dataset, Billing, "ds2") is not null,
            "T-3b D13: MarkProjectStale keeps stored rows and cold parts intact");

        var tablesBeforeRelist = source.TableCalls;
        var knownBeforeRelist = KnownCalls();
        await Build(search, source, id, stale: true);
        check(source.TableCalls == tablesBeforeRelist
            && KnownCalls() == knownBeforeRelist
            && search.StaleProjectsOf(id).Count == 0
            && search.RelistOf(id).Count == 0,
            "T-3b D13: Spread puts datasets in Relist (not Stale), unchanged cold/stub datasets skip details and Known");

        // K14: Ctrl+Shift+R BigQuery dataset scope with cold parts refreshes dataset cleanly!
        source.Projects[Billing]["ds1"] = [new Item("TABLE", "t1", 1000, Columns: 4, ColPrefix: "k14_col_")];
        var knownBeforeK14 = KnownCalls();
        await Build(search, source, id, scope: new(Billing, "ds1"));
        await search.Store.Idle();
        var k14Ds = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "ds1", "t1"])]));
        check(k14Ds.Answers[0].Items.Any(i => i.Name == "k14_col_3") && KnownCalls() > knownBeforeK14,
            $"T-3b K14: Ctrl+Shift+R BigQuery dataset scope refreshes dataset with cold parts, and the check's count of Known sees it (known={KnownCalls() - knownBeforeK14})");

        // K14: Ctrl+Shift+R BigQuery project-only scope runs Spread and refreshes every dataset (including stub-only ds2)!
        search.MarkProjectStale(id, Billing);
        source.Projects[Billing]["ds2"] = [new Item("TABLE", "t2", 1000, Columns: 3, ColPrefix: "proj_k14_")];
        await Build(search, source, id, scope: new(Billing, null));
        await search.Store.Idle();
        var k14Proj = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "ds2", "t2"])]));
        check(search.StaleProjectsOf(id).Count == 0 && search.RelistOf(id).Count == 0
            && k14Proj.Answers[0].Items.Any(i => i.Name == "proj_k14_2"),
            "T-3b K14: Ctrl+Shift+R BigQuery project-only scope runs Spread and refreshes stub-only datasets");
    }

    // ---- 13. Round 1 adversarial regression checks (#131 #16 & #135 #10c) ----

    private static async Task Round1RegressionChecksAsync(Action<bool, string> check)
    {
        // 13a. SaveUnderTurnAsync never hangs on concurrent normal Save or MarkStale (no two-way deadlock or unresolved TCS).
        {
            using var folder = new TempFolder();
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "turn_ds", new Item("TABLE", "t1", 1000, Columns: 2));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();

            var index = search.IndexOf(id)!;
            var scope = index.Sink!.Scope;
            var cur = index.Get(Billing + "\u0001turn_ds")!;
            var curEntries = ObjectSearchService.EntriesOf(cur, definitions: true);
            var built1 = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "turn_ds", curEntries, children: true, definitions: true)!;
            built1.Sync = cur.Sync;
            built1.StaleSeen = cur.StaleSeen;
            built1.BuiltOnVersion = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "turn_ds");
            built1.SaveWhenHeld = false;
            var builtNormal = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "turn_ds", curEntries, children: true, definitions: true)!;
            builtNormal.Sync = cur.Sync;
            builtNormal.StaleSeen = search.Store.StaleSeq;
            builtNormal.SaveWhenHeld = true;

            try
            {
                using var turn = await search.Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, Billing, "turn_ds", CancellationToken.None);
                var turnSaveTask = search.Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built1, turn, CancellationToken.None);
                // Normal Save racing while ExternalTurn SaveWork is queued must defer (not displace/deadlock)!
                search.Store.Save(scope, IndexUnitKind.Dataset, builtNormal);
                var outcome1 = await turnSaveTask.WaitAsync(Settle);
                check(outcome1 == ApplySaveOutcome.Committed,
                    $"T-3b R1: SaveUnderTurnAsync commits cleanly without deadlocking against a racing normal Save ({outcome1})");
            }
            finally
            {
                index.Abandon(built1);
                index.Abandon(builtNormal);
            }
            await search.Store.Idle();

            // MarkStale displacing an ExternalTurn save resolves Outcome as Marked (never hangs).
            var built2 = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "turn_ds", curEntries, children: true, definitions: true)!;
            built2.Sync = cur.Sync;
            built2.StaleSeen = cur.StaleSeen;
            built2.BuiltOnVersion = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "turn_ds");
            built2.SaveWhenHeld = false;
            try
            {
                using var turn2 = await search.Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, Billing, "turn_ds", CancellationToken.None);
                search.Store.MarkStale(scope, Billing, "turn_ds");
                var outcome2 = await search.Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built2, turn2, CancellationToken.None).WaitAsync(Settle);
                check(outcome2 == ApplySaveOutcome.Marked,
                    $"T-3b R1: SaveUnderTurnAsync resolves Marked when DDL-marked ({outcome2})");
            }
            finally
            {
                index.Abandon(built2);
            }
            await search.Store.Idle();
        }

        // 13b. MergeBelowApplied: slower save behind slot.Applied merges newer details off writer thread, adopts onto held copy, and leaks 0 budget after Forget.
        {
            using var folder = new TempFolder();
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "below_ds", new Item("TABLE", "t1", 1000, Columns: 2));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();

            var index = search.IndexOf(id)!;
            var scope = index.Sink!.Scope;
            var baseCopy = index.Get(Billing + "\u0001below_ds")!;
            var baseEntries = ObjectSearchService.EntriesOf(baseCopy, definitions: true);

            // Apply a newer detail (fetch higher than slower read's fetch) and commit to disk so slot.Applied rises.
            var newerFetch = search.NextDetailFetch() + 20;
            search.TableRead(id, Billing, "below_ds", "t1", MakeTable("t1", 1000, "col_0", "col_1", "newer_applied_col"), detailFetch: newerFetch);
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();

            // Now submit a slower read whose AppliedNumber is below slot.Applied and whose FreshWholeRead is false.
            var slower = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "below_ds", baseEntries, children: true, definitions: true)!;
            slower.Sync = baseCopy.Sync;
            slower.StaleSeen = search.Store.StaleSeq;
            slower.AppliedNumber = 1;
            slower.FreshWholeRead = false;
            slower.SaveWhenHeld = true;
            slower.RefreshStub();
            index.Put(slower);
            await search.Store.Idle();
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();

            var afterLookup = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "below_ds", "t1"])]));
            var preservedNewer = afterLookup.Answers[0].Items.Any(i => i.Name == "newer_applied_col");
            search.Forget(id);
            await search.Store.Idle();
            check(preservedNewer && search.Budget.Used == 0,
                $"T-3b R1: MergeBelowApplied preserves newer applied details and leaks zero budget after Forget (preserved={preservedNewer}, used={search.Budget.Used})");
        }

        // 13c. EntriesOf preserves Unconfirmed + PutBack on undetailed (Detail == null) entries.
        {
            using var search = Session(null);
            var id = Guid.NewGuid().ToString();
            var index = search.IndexForChecks(id, IndexStoreScope.BigQuery("u@test")!);
            var undetailed = new List<BigQueryEntry>
            {
                new("bqTable", "bqTables", null, "t_fail", 1000, null, Detail: null, Unconfirmed: true, PutBack: false),
                new("bqTable", "bqTables", null, "t_pb_null", 1000, null, Detail: null, Unconfirmed: true, PutBack: true)
            };
            var built = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "und_ds", undetailed, children: true, definitions: true)!;
            try
            {
                var roundTripped = ObjectSearchService.EntriesOf(built, definitions: true);
                var eFail = roundTripped.Single(e => e.Name == "t_fail");
                var ePb = roundTripped.Single(e => e.Name == "t_pb_null");
                check(eFail.Detail is null && eFail.Unconfirmed && !eFail.PutBack
                    && ePb.Detail is null && ePb.Unconfirmed && ePb.PutBack,
                    "T-3b R1: EntriesOf preserves Unconfirmed and PutBack on Detail == null entries");
            }
            finally
            {
                index.Abandon(built);
            }
        }

        // 13d. OnUnitCommitted with two pending objects (table A fetch=50, table B fetch=60) where ONLY table B commits: table A stays pending!
        {
            using var folder = new TempFolder();
            using var search = Session(folder);
            search.ApplyDelay = Hold;
            search.ApplyMaxDelay = Hold;
            var source = new Source();
            source.Add(Billing, "two_obj",
                new Item("TABLE", "tbl_a", 1000, Columns: 1),
                new Item("TABLE", "tbl_b", 1000, Columns: 1));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();

            var fetchA = search.NextDetailFetch();
            var fetchB = search.NextDetailFetch();
            search.TableRead(id, Billing, "two_obj", "tbl_a", MakeTable("tbl_a", 1000, "col_0", "pend_a"), detailFetch: fetchA);
            search.TableRead(id, Billing, "two_obj", "tbl_b", MakeTable("tbl_b", 1000, "col_0", "pend_b"), detailFetch: fetchB);

            // Commit a read that updates ONLY tbl_b with fetchB (leaving tbl_a at fetch < fetchA): OnUnitCommitted must keep tbl_a pending!
            var index = search.IndexOf(id)!;
            var cur = index.Get(Billing + "\u0001two_obj")!;
            var entries = ObjectSearchService.EntriesOf(cur, definitions: true);
            for (var i = 0; i < entries.Count; i++)
                if (entries[i].Name == "tbl_b")
                    entries[i] = entries[i] with { Detail = BigQueryEntries.FromTable(MakeTable("tbl_b", 1000, "col_0", "pend_b")) with { DetailFetch = fetchB } };
            var onlyB = new BigQueryReader(search.Limits, search.Pool, null, 0, 0).Read(Billing, "two_obj", entries, children: true, definitions: true)!;
            onlyB.Sync = cur.Sync;
            onlyB.StaleSeen = search.Store.StaleSeq;
            onlyB.AppliedNumber = fetchB;
            onlyB.FreshWholeRead = false;
            onlyB.SaveWhenHeld = true;
            onlyB.RefreshStub();
            index.Put(onlyB);
            await search.Store.Idle();

            check(search.TryGetPendingDetail(id, Billing, "two_obj", "bqTable", "tbl_a") is not null
                && search.TryGetPendingDetail(id, Billing, "two_obj", "bqTable", "tbl_b") is null,
                "T-3b R1: OnUnitCommitted drops per-object covered tbl_b while keeping uncovered earlier-fetch tbl_a pending");
        }

        // 13e. OverlayFor: older pending detail must NOT override newer held entry whose Children tier is cold (only ChildrenLeftOut counts as no details).
        {
            using var folder = new TempFolder();
            using var search = Session(folder);
            search.ApplyDelay = search.ApplyMaxDelay = Hold;
            var source = new Source();
            source.Add(Billing, "cold_ov", new Item("TABLE", "t1", 1000, Columns: 2));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();

            var index = search.IndexOf(id)!;
            var unit = index.Get(Billing + "\u0001cold_ov")!;
            // Enqueue an older pending detail (fetch = 1) while unit holds fetch > 1, then evict Children.
            search.TableRead(id, Billing, "cold_ov", "t1", MakeTable("t1", 1000, "stale_overlay_col"), detailFetch: 1);
            index.Evict(unit, IndexLedgerTier.Children);
            var bqLookup = search.LookupBigQuery(id, Billing);
            var ds = bqLookup.Dataset(Billing, "cold_ov");
            var obj = bqLookup.Object(ds, "t1");
            var facts = obj is { } o ? bqLookup.FactsOf(o) : null;
            var winner = bqLookup.OverlayFor(Billing, "cold_ov", "t1", obj, facts);
            check(unit.Table.ChildrenCold && winner is null,
                "T-3b R1: OverlayFor does not let an older pending detail override a newer held entry with ChildrenCold");
        }

        // 13f. Async lookup path: jump with details=true NEVER loads cold Children; SQL 3-part with details=true loads cold Children;
        // cold Listing loads cleanly via LoadPartAsync + RebuildWholeFallbacks increments on room denial!
        {
            using var folder = new TempFolder();
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "jump_ds", new Item("TABLE", "orders", 1000, Columns: 2, Description: "Desc"));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();

            var bqIdx = search.IndexOf(id)!;
            var bqUnit = bqIdx.Get(Billing + "\u0001jump_ds")!;
            bqIdx.Evict(bqUnit, IndexLedgerTier.Children);
            var jumpReq = new LanguageLookupArgs(id, [new LanguageLookupPath([], Prefix: "ord", Mode: "jump", Dataset: "jump_ds", Details: true)], Wait: true);
            var jumpRes = await search.LookupBigQueryAsync(jumpReq, Billing, search.HoverWaitBudget, CancellationToken.None);
            check(!bqUnit.IsHot(IndexLedgerTier.Children) && jumpRes.Answers[0].State == "partial",
                "T-3b R1: jump with details=true never loads cold Children");

            // SQL Server: 3-part with details=true loads cold Children, and cold Listing loads via LoadPartAsync!
            var sqlId = Guid.NewGuid().ToString();
            var sqlScope = IndexStoreScope.SqlServer("srv", "auth")!;
            var sqlIdx = search.IndexForChecks(sqlId, sqlScope);
            var builder = new ObjectTable.Builder();
            builder.Text("dbo");
            builder.Text("Orders");
            builder.Text("OrderId");
            var tblAt = builder.Add("table", "Tables", null, "dbo", "Orders", null, false);
            builder.Attach(builder.Add("column", "Columns", null, null, "OrderId", null, false), tblAt, false);
            var rawTbl = builder.Build();
            var tblTexts = new object?[rawTbl.Texts.Count];
            for (var i = 0; i < tblTexts.Length; i++)
                if (rawTbl.Texts[i] is { } txt)
                    tblTexts[i] = search.Pool.TryAcquire(txt, 0, out _, force: true, namesTier: i < rawTbl.NameTextCount);
            var tbl = rawTbl.WithTexts(tblTexts);
            var (nb, cb, dbBytes) = tbl.ComputeTierStructuralBytes(null, true);
            var sqlBytes = nb + cb + dbBytes + 8;
            search.Budget.Force(sqlBytes);
            var sqlDb = new DatabaseIndex("AppDb", tbl, sqlBytes, 0, 0, pooled: true)
            {
                Extra = new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 },
                Number = search.Store.ReadNumber(),
                SaveWhenHeld = true
            };
            sqlDb.RefreshStub();
            sqlIdx.Put(sqlDb);
            await search.Store.Idle();

            sqlIdx.Evict(sqlDb, IndexLedgerTier.Children);
            sqlIdx.Evict(sqlDb, IndexLedgerTier.Listing);
            var sqlReq3 = new LanguageLookupArgs(sqlId, [new LanguageLookupPath(["AppDb", "dbo", "Orders"], Details: true)], Wait: true);
            var sqlRes3 = await search.LookupSqlAsync(sqlReq3, search.HoverWaitBudget, CancellationToken.None);
            check(sqlDb.IsHot(IndexLedgerTier.Children) && sqlRes3.Answers[0].Items.Any(i => i.Name == "OrderId"),
                "T-3b R1: SQL Server 3-part language.lookup with details loads cold Children");

            var listOutcome = await search.LoadPartAsync(sqlId, sqlDb.Key, IndexLedgerTier.Listing);
            check(listOutcome is PartLoadOutcome.Attached or PartLoadOutcome.Adopted && !sqlDb.Extra.IsEmpty,
                "T-3b R1: SQL Server cold Listing attaches cleanly via LoadPartAsync(Listing)");

            // Tight-memory room fallback increments RebuildWholeFallbacks!
            sqlIdx.Evict(sqlDb, IndexLedgerTier.Children);
            sqlIdx.Evict(sqlDb, IndexLedgerTier.Names);
            var squeeze = Math.Max(0, search.Budget.Free - 256);
            var took = search.Budget.TryTake(squeeze, 0);
            var fallbacksBefore = search.RebuildWholeFallbacks;
            var hotFail = await search.EnsureAllPartsHotForRebuildForChecksAsync(sqlId, sqlDb.Key, needListing: false);
            if (took) search.Budget.Release(squeeze);
            check(!hotFail.Ready && hotFail.ForRoom && search.RebuildWholeFallbacks > fallbacksBefore,
                $"T-3b R1: room-denied cold load reports ForRoom and increments RebuildWholeFallbacks (ready={hotFail.Ready}, forRoom={hotFail.ForRoom}, before={fallbacksBefore}, after={search.RebuildWholeFallbacks})");
        }
    }

    // ---- 14. Round 2 regression checks (#160 & #161) ----

    private static async Task Round2RegressionChecksAsync(Action<bool, string> check)
    {
        // 14a: In-flight MarkStale cancelling an active SaveUnderTurnAsync resolves ApplySaveOutcome.Marked (not FencedByClear).
        using (var folder = new TempFolder())
        {
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "r2mark", new Item("TABLE", "t1", 1_700_000_000_000));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();
            var idx = search.Held(id);
            var scope = idx.Sink!.Scope;
            var key = Billing + "\u0001r2mark";
            var baseCopy = idx.Get(key)!;
            var baseVer = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2mark");

            var fetchNum = search.Store.NextFetchNumber();
            var entries = new List<BigQueryEntry>
            {
                new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null,
                    Detail: new BigQueryDetail(null, null, null, [new BigQueryColumn("id", false, "INT64", false, null)],
                        Description: "in-flight write", Created: 1_700_000_000_000, DetailFetch: fetchNum))
            };
            var built = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2mark", entries, children: true, definitions: true)!;
            built.Sync = baseCopy.Sync;
            built.StaleSeen = baseCopy.StaleSeen;
            built.BuiltOnVersion = baseVer;
            built.BuiltByNumber = baseCopy.BuiltByNumber;
            built.AppliedNumber = fetchNum;
            built.SaveWhenHeld = false;
            built.RefreshStub();

            var writingEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var allowWriteContinue = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.Store.Saving = _ =>
            {
                writingEntered.TrySetResult();
                allowWriteContinue.Task.Wait(TimeSpan.FromSeconds(5));
            };

            ApplySaveOutcome inflightOutcome;
            try
            {
                using var turn = await search.Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, Billing, "r2mark", CancellationToken.None);
                var saveTask = search.Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built, turn, CancellationToken.None);
                await writingEntered.Task.WaitAsync(Settle);
                // Trigger MarkStale while SaveUnderTurnAsync is paused before Encode so stop.Token cancels Encode -> OutcomeForCanceled.
                search.Store.MarkStale(scope, Billing, "r2mark");
                allowWriteContinue.TrySetResult();
                inflightOutcome = await saveTask.WaitAsync(Settle);
            }
            finally
            {
                search.Store.Saving = null;
                allowWriteContinue.TrySetResult();
                idx.Abandon(built);
            }
            await search.Store.Idle();
            check(inflightOutcome == ApplySaveOutcome.Marked,
                $"T-3b R2: in-flight MarkStale cancelling SaveUnderTurnAsync before Encode returns Marked via OutcomeForCanceled (outcome={inflightOutcome})");

            // Also verify DamagedFile + fast DbOpened replacement still classifies the unwinding E1 save as FencedByDamage (not FencedByClear).
            await Build(search, source, id, scope: new BigQueryIndexScope(Billing, "r2mark"));
            await search.Store.Idle();
            var baseCopy2 = idx.Get(key)!;
            var baseVer2 = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2mark");
            var fetchNum2 = search.Store.NextFetchNumber();
            var built2 = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2mark",
                [new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null,
                    Detail: new BigQueryDetail(null, null, null, [new BigQueryColumn("id", false, "INT64", false, null)],
                        Description: "damage-race write", Created: 1_700_000_000_000, DetailFetch: fetchNum2))],
                children: true, definitions: true)!;
            built2.Sync = baseCopy2.Sync;
            built2.StaleSeen = baseCopy2.StaleSeen;
            built2.BuiltOnVersion = baseVer2;
            built2.BuiltByNumber = baseCopy2.BuiltByNumber;
            built2.AppliedNumber = fetchNum2;
            built2.SaveWhenHeld = false;
            built2.RefreshStub();

            var savingDmg = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var releaseDmg = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var reopenedTcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.Store.Opened = () => reopenedTcs.TrySetResult();
            search.Store.Saving = _ =>
            {
                savingDmg.TrySetResult();
                releaseDmg.Task.Wait(TimeSpan.FromSeconds(5));
            };
            ApplySaveOutcome dmgOutcome;
            try
            {
                using var turn2 = await search.Store.AcquireUnitTurnAsync(scope, IndexUnitKind.Dataset, Billing, "r2mark", CancellationToken.None);
                var dmgSaveTask = search.Store.SaveUnderTurnAsync(scope, IndexUnitKind.Dataset, built2, turn2, CancellationToken.None);
                await savingDmg.Task.WaitAsync(Settle);
                // Trigger DamagedFile AND wait for replacement DbOpened (which resets lastEpochCause = None) BEFORE releasing the E1 writer thread!
                search.Store.Db.Db!.Damaged?.Invoke();
                await reopenedTcs.Task.WaitAsync(Settle);
                releaseDmg.TrySetResult();
                dmgOutcome = await dmgSaveTask.WaitAsync(Settle);
            }
            finally
            {
                search.Store.Saving = null;
                search.Store.Opened = null;
                releaseDmg.TrySetResult();
                idx.Abandon(built2);
            }
            await search.Store.Idle();
            check(dmgOutcome == ApplySaveOutcome.FencedByDamage,
                $"T-3b R3: DamagedFile + fast DbOpened still classifies unwinding E1 SaveUnderTurnAsync as FencedByDamage (outcome={dmgOutcome})");

            search.Forget(id);
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3b R2 (14a): budget and pool drain to zero (used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }

        // 14b: MergeBelowApplied with BuiltOn = baseCopy.VersionCell succeeds (no VersionMoved), AND stale listing (< slot.Listing) is rejected without overwriting disk.
        using (var folder = new TempFolder())
        {
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "r2merge", new Item("TABLE", "t1", 1_700_000_000_000));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();
            var idx = search.Held(id);
            var scope = idx.Sink!.Scope;
            var key = Billing + "\u0001r2merge";
            var v1Copy = idx.Get(key)!;
            var v1Listing = search.Store.GetSlotListing(scope, IndexUnitKind.Dataset, Billing, "r2merge");

            // Apply a newer detail via TableRead (advances disk version to v2 and slot.Applied > v1Listing).
            search.TableRead(id, Billing, "r2merge", "t1", new Table
            {
                Type = "TABLE",
                CreationTime = 1_700_000_000_000,
                Description = "newer applied detail",
                Schema = new TableSchema { Fields = [new TableFieldSchema { Name = "applied_col", Type = "STRING", Mode = "NULLABLE" }] }
            });
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();
            var appliedSlot = search.Store.GetSlotApplied(scope, IndexUnitKind.Dataset, Billing, "r2merge");
            var v2Version = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2merge");

            // Slower Pass-2-style copy: BuiltOn = v1Copy.VersionCell (points at pre-Apply v1!), StaleSeen == v1Listing (>= slot.Listing), older detailFetch.
            var slowerEntries = new List<BigQueryEntry>
            {
                new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null,
                    Detail: new BigQueryDetail(null, null, null, [new BigQueryColumn("old_col", false, "STRING", false, null)],
                        Description: "slower pass2 detail", Created: 1_700_000_000_000, DetailFetch: Math.Max(1, v1Listing - 1)))
            };
            var slower = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2merge", slowerEntries, children: true, definitions: true)!;
            slower.Sync = v1Copy.Sync;
            slower.StaleSeen = v1Listing;
            slower.BuiltOn = v1Copy.VersionCell; // Points at v1, which moved to v2 when Apply committed!
            slower.BuiltByNumber = v1Listing;
            slower.AppliedNumber = Math.Max(1, v1Listing - 1);
            slower.SaveWhenHeld = true;
            slower.RefreshStub();
            idx.Put(slower);
            await search.Store.Idle();
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();

            var afterMerge = idx.Get(key)!;
            var mergedColNames = Enumerable.Range(0, afterMerge.Table.Count).Where(i => afterMerge.Table.Parent(i) >= 0).Select(i => afterMerge.Table.Name(i)).ToList();
            var v3Version = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2merge");
            check(v3Version > v2Version && mergedColNames.Contains("applied_col"),
                $"T-3b R2: MergeBelowApplied with BuiltOn=v1Cell commits onto v2 preserving applied_col (v2={v2Version}, v3={v3Version}, cols={string.Join(',', mergedColNames)})");

            // Now add t2 via a newer listing (raises slot.Listing above v1Listing), then save a STALE listing (StaleSeen < slot.Listing, only t1).
            source.Add(Billing, "r2merge", new Item("TABLE", "t1", 1_700_000_000_000), new Item("TABLE", "t2", 1_700_000_000_100));
            await Build(search, source, id, scope: new BigQueryIndexScope(Billing, "r2merge"));
            await search.Store.Idle();
            var newerListing = search.Store.GetSlotListing(scope, IndexUnitKind.Dataset, Billing, "r2merge");
            // Raise applied above newerListing via TableRead on t2.
            search.TableRead(id, Billing, "r2merge", "t2", MakeTable("t2", 1_700_000_000_100, "t2_col"));
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();

            var staleEntries = new List<BigQueryEntry>
            {
                new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null,
                    Detail: new BigQueryDetail(null, null, null, [new BigQueryColumn("stale_col", false, "STRING", false, null)],
                        Created: 1_700_000_000_000, DetailFetch: 1))
            };
            var staleCopy = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2merge", staleEntries, children: true, definitions: true)!;
            staleCopy.Sync = v1Copy.Sync;
            staleCopy.StaleSeen = v1Listing; // Strictly < newerListing!
            staleCopy.BuiltByNumber = v1Listing;
            staleCopy.AppliedNumber = 1;
            staleCopy.SaveWhenHeld = true;
            staleCopy.RefreshStub();
            var versionBeforeStale = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2merge");
            search.Store.Save(scope, IndexUnitKind.Dataset, staleCopy);
            await search.Store.Idle();
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();
            idx.Abandon(staleCopy);

            var savedAfterStale = search.Store.Find(scope, IndexUnitKind.Dataset, Billing, "r2merge");
            var loadedAfterStale = search.Store.Load(savedAfterStale!, idx, search.Limits, search.Pool);
            var hasT2 = loadedAfterStale.Value is { } diskAfterStale && Enumerable.Range(0, diskAfterStale.Table.Count).Any(i => diskAfterStale.Table.Name(i) == "t2");
            if (loadedAfterStale.Value is not null) idx.Abandon(loadedAfterStale.Value);
            check(hasT2 && search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2merge") == versionBeforeStale,
                $"T-3b R2: stale listing (StaleSeen < slot.Listing) is rejected and never overwrites newer disk listing with t2 (hasT2={hasT2})");

            search.Forget(id);
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3b R2 (14b): budget and pool drain to zero (used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }

        // 14c: OnUnitCommitted on a ChildrenLeftOut cut commit: matching DetailsDigest keeps hydrate in overlay; differing DetailsDigest exits + raises droppedAt + emits evicted.
        using (var folder = new TempFolder())
        {
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "r2cut", new Item("TABLE", "t1", 1_700_000_000_000, Columns: 2));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();
            var idx = search.Held(id);
            var scope = idx.Sink!.Scope;

            // Replace held unit with a ChildrenLeftOut cut unit on disk.
            // Match the hydrate's structured schema as well as its display columns.
            var origDetail = BigQueryEntries.FromTable(MakeTable("t1", 1_700_000_000_000, "col_0", "col_1")) with
            {
                DetailFetch = search.Store.NextFetchNumber()
            };
            var cutEntries = new List<BigQueryEntry> { new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null, Detail: origDetail) };
            var cutRead = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2cut", cutEntries, children: false, definitions: true)!;
            cutRead.Sync = new BigQuerySync(false, 0, 0, 0, null).ToBytes();
            cutRead.StaleSeen = search.Store.StaleSeq;
            cutRead.SaveWhenHeld = true;
            cutRead.RefreshStub();
            idx.Put(cutRead);
            await search.Store.Idle();

            var evictedEvents = new List<string>();
            search.HydratedEvicted = (_, targets, _) => { foreach (var t in targets) evictedEvents.Add(t.Name); };

            // Hydrate t1 -> kept in overlay on cut unit.
            await search.HydrateBigQueryAsync(new LanguageHydrateArgs(id, [new LanguageHydrateTarget(Billing, "r2cut", "t1", "table")]), source, CancellationToken.None);
            await search.FlushPendingApplyAsync();
            check(search.TryGetPendingDetail(id, Billing, "r2cut", "bqTable", "t1") is not null,
                "T-3b R2 (14c): hydrate detail stays kept in overlay on ChildrenLeftOut cut unit");

            // Commit another ChildrenLeftOut cut read with SAME DetailsDigest (and higher DetailFetch) -> hydrate MUST stay in overlay (no evicted).
            var sameDetailFetch = search.Store.NextFetchNumber();
            var sameCutEntries = new List<BigQueryEntry>
            {
                new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null,
                    Detail: origDetail with { DetailFetch = sameDetailFetch })
            };
            var sameCut = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2cut", sameCutEntries, children: false, definitions: true)!;
            sameCut.Sync = cutRead.Sync;
            sameCut.StaleSeen = search.Store.StaleSeq;
            sameCut.SaveWhenHeld = true;
            sameCut.RefreshStub();
            idx.Put(sameCut);
            await search.Store.Idle();
            check(search.TryGetPendingDetail(id, Billing, "r2cut", "bqTable", "t1") is not null && evictedEvents.Count == 0,
                $"T-3b R2 (14c): cut commit with matching DetailsDigest keeps hydrate in overlay without evicted (evicted={evictedEvents.Count})");

            // Commit a ChildrenLeftOut cut read with DIFFERING DetailsDigest (added column, higher DetailFetch) -> hydrate exits, raises droppedAt, emits evicted!
            var diffDetailFetch = search.Store.NextFetchNumber();
            var diffDetail = BigQueryEntries.FromTable(MakeTable("t1", 1_700_000_000_000, "col_0", "col_1", "col_new")) with
            {
                DetailFetch = diffDetailFetch
            };
            var diffCutEntries = new List<BigQueryEntry> { new("bqTable", "bqTables", null, "t1", 1_700_000_000_000, null, Detail: diffDetail) };
            var diffCut = new BigQueryReader(search.Limits, search.Pool, null).Read(Billing, "r2cut", diffCutEntries, children: false, definitions: true)!;
            diffCut.Sync = cutRead.Sync;
            diffCut.StaleSeen = search.Store.StaleSeq;
            diffCut.SaveWhenHeld = true;
            diffCut.RefreshStub();
            idx.Put(diffCut);
            await search.Store.Idle();
            check(search.TryGetPendingDetail(id, Billing, "r2cut", "bqTable", "t1") is null
                && evictedEvents.Contains("t1")
                && search.Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, diffCut) > 0,
                $"T-3b R2 (14c): cut commit with differing DetailsDigest removes hydrate, emits evicted, and raises droppedAt (evicted={evictedEvents.Count}, droppedAt={search.Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, diffCut)})");

            search.Forget(id);
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3b R2 (14c): budget and pool drain to zero (used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }

        // 14d: Cold-part Apply never forges slot.Listing, non-hydrate WaitMark wakes on listing commit, and chained pendingPass2 merges preserve all movedDetails.
        using (var folder = new TempFolder())
        {
            using var search = Session(folder);
            var source = new Source();
            source.Add(Billing, "r2misc", new Item("TABLE", "t1", 1_700_000_000_000), new Item("TABLE", "t2", 1_700_000_000_000));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();
            var idx = search.Held(id);
            var scope = idx.Sink!.Scope;
            var key = Billing + "\u0001r2misc";
            var origListing = search.Store.GetSlotListing(scope, IndexUnitKind.Dataset, Billing, "r2misc");

            // Evict dataset to stub-only, then run cold-part Apply -> slot.Listing must NOT advance!
            var heldUnit = idx.Get(key)!;
            idx.Evict(heldUnit, IndexLedgerTier.Names);
            search.TableRead(id, Billing, "r2misc", "t1", MakeTable("t1", 1_700_000_000_000, "cold_applied_col"));
            await search.FlushPendingApplyAsync();
            await search.Store.Idle();
            var listingAfterColdApply = search.Store.GetSlotListing(scope, IndexUnitKind.Dataset, Billing, "r2misc");
            check(listingAfterColdApply == origListing,
                $"T-3b R2 (14d): cold-part Apply preserves slot.Listing without forging a new counter (orig={origListing}, after={listingAfterColdApply})");

            // Chained pendingPass2 merges preserve earlier movedDetails AND atomically update pendingPass2Map so Flush saves merged to disk!
            var pp2 = idx.Get(key)!;
            pp2.PendingPass2 = true;
            pp2.SaveWhenHeld = true;
            pp2.StaleSeen = search.Store.StaleSeq;
            pp2.BuiltOn = null;
            pp2.BuiltOnVersion = search.Store.GetSlotVersion(scope, IndexUnitKind.Dataset, Billing, "r2misc");
            search.TrackPendingPass2ForTests(id, scope, pp2, pp2.Bytes);
            search.TableRead(id, Billing, "r2misc", "t1", MakeTable("t1", 1_700_000_000_000, "pp2_col_1"));
            await search.FlushPendingApplyAsync();
            search.TableRead(id, Billing, "r2misc", "t2", MakeTable("t2", 1_700_000_000_000, "pp2_col_2"));
            await search.FlushPendingApplyAsync();
            var finalPp2 = idx.Get(key)!;
            var movedNames = finalPp2.SnapshotMovedDetails().Select(m => m.Name).ToHashSet(StringComparer.Ordinal);
            check(movedNames.Contains("t1") && movedNames.Contains("t2"),
                $"T-3b R2 (14d): chained pendingPass2 Apply merges carry forward earlier movedDetails (moved={string.Join(',', movedNames)})");
            var flushed = await search.FlushPendingPass2ForTestsAsync();
            await search.Store.Idle();
            var savedAfterFlush = search.Store.Find(scope, IndexUnitKind.Dataset, Billing, "r2misc");
            var loadedAfterFlush = search.Store.Load(savedAfterFlush!, idx, search.Limits, search.Pool);
            var diskColsAfterFlush = loadedAfterFlush.Value is { } diskPp2
                ? Enumerable.Range(0, diskPp2.Table.Count).Where(i => diskPp2.Table.Parent(i) >= 0).Select(i => diskPp2.Table.Name(i)).ToHashSet(StringComparer.Ordinal)
                : new HashSet<string>(StringComparer.Ordinal);
            if (loadedAfterFlush.Value is not null) idx.Abandon(loadedAfterFlush.Value);
            check(flushed && !finalPp2.PendingPass2 && diskColsAfterFlush.Contains("pp2_col_1") && diskColsAfterFlush.Contains("pp2_col_2"),
                $"T-3b R3 (14d): pendingPass2 flush saves merged copy to disk with both t1 & t2 details and clears PendingPass2 (flushed={flushed}, pending={finalPp2.PendingPass2}, cols={string.Join(',', diskColsAfterFlush)})");

            // Non-hydrate WaitMark wakes automatically when a newer listing commits (without requiring any hydrate).
            search.ApplyDelay = TimeSpan.FromMinutes(1);
            search.ApplyMaxDelay = TimeSpan.FromMinutes(1);
            var postMarkFetch = search.Store.NextFetchNumber() + 10;
            search.TableRead(id, Billing, "r2misc", "t1", MakeTable("t1", 1_700_000_000_000, "post_mark_col"), detailFetch: postMarkFetch);
            search.Store.MarkStale(scope, Billing, "r2misc");
            await search.Store.Idle();
            search.ApplyDelay = TimeSpan.FromMilliseconds(20);
            search.ApplyMaxDelay = TimeSpan.FromMilliseconds(80);
            await search.FlushPendingApplyAsync();
            check(search.TryGetPendingDetail(id, Billing, "r2misc", "bqTable", "t1") is not null,
                "T-3b R2 (14d): non-hydrate post-mark TableRead parks on WaitMark until a listing > mark commits");

            var wokeApply = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            search.AfterApplyJobForChecks = (_, ds, outcome) =>
            {
                if (ds == "r2misc" && outcome is "committed" or "in-memory" or "unchanged")
                    wokeApply.TrySetResult(outcome);
            };
            await Build(search, source, id, scope: new BigQueryIndexScope(Billing, "r2misc"));
            await search.Store.Idle();
            var wokeOutcome = await wokeApply.Task.WaitAsync(Settle);
            search.AfterApplyJobForChecks = null;
            check(wokeOutcome is "committed" or "in-memory" or "unchanged" && search.TryGetPendingDetail(id, Billing, "r2misc", "bqTable", "t1") is null,
                $"T-3b R2 (14d): non-hydrate WaitMark item wakes and drains automatically on listing commit (outcome={wokeOutcome})");

            search.Forget(id);
            await search.Store.Idle();
            check(search.Budget.Used == 0 && search.Pool.Stats.Texts == 0,
                $"T-3b R2 (14d): budget and pool drain to zero (used={search.Budget.Used}, texts={search.Pool.Stats.Texts})");
        }
    }

    // ---- 15. Merge integration regressions (T-3b x T-3c x EvictionEnabled = true) ----

    private static async Task MergeIntegrationRegressionChecksAsync(Action<bool, string> check)
    {
        // 15a. FreeRetryRoomBytes(floor, creditUnit) agrees between Pins == 0 (DueOnUseLocked) and Pins == 1 (ShouldRecoverUnchanged)
        //      when creditUnit is saved & evictable with pooled texts and LookupBytes > 0, and treats partially-leased HydratedOnly as unevictable.
        using (var folder = new TempFolder())
        {
            const long limit = 2 * 1024 * 1024;
            using var search = Session(folder, memoryBytes: limit);
            var sqlId = Guid.NewGuid().ToString();
            var sqlScope = IndexStoreScope.SqlServer("srv-merge", "sa")!;
            var sqlIdx = search.IndexForChecks(sqlId, sqlScope);
            var builder = new ObjectTable.Builder();
            builder.Text("dbo");
            for (var i = 0; i < 40; i++)
            {
                var name = $"PooledTable_{i:D2}_" + new string('X', 200);
                var def = $"CREATE VIEW dbo.{name} AS SELECT '" + new string((char)('A' + (i % 26)), 600) + "'";
                builder.Text(name);
                builder.Text(def);
                var vAt = builder.Add("view", "Views", null, "dbo", name, null, false);
                builder.SetDefinition(vAt, def, false);
            }
            var rawTbl = builder.Build();
            var pooled = new object?[rawTbl.Texts.Count];
            for (var i = 0; i < pooled.Length; i++)
                if (rawTbl.Texts[i] is { } txt)
                    pooled[i] = search.Pool.TryAcquire(txt, 0, out _, force: true, namesTier: i < rawTbl.NameTextCount);
            var tbl = rawTbl.WithTexts(pooled);
            var (nb, cb, dbBytes) = tbl.ComputeTierStructuralBytes(null, true);
            var unitBytes = nb + cb + dbBytes;
            search.Budget.Force(unitBytes);
            var savedUnit = new DatabaseIndex("CreditDb", tbl, unitBytes, 40, 1, pooled: true)
            {
                Sync = new SqlSync(true, true, 1, DateTime.UtcNow.Ticks, Guid.NewGuid(), 1, new byte[SqlSync.DigestBytes], 0, new byte[SqlSync.DigestBytes]).ToBytes(),
                LeftOut = 1,
                Number = search.Store.ReadNumber(),
                SaveWhenHeld = true
            };
            savedUnit.RefreshStub();
            sqlIdx.Put(savedUnit);
            await search.Store.Idle();
            // Force lookup array build so LookupBytes > 0 as well.
            _ = search.Lookup(sqlId)!.Objects("CreditDb", "dbo", $"PooledTable_00_" + new string('X', 200));
            check(savedUnit.DiskCopy == IndexDiskCopy.Saved && savedUnit.LookupBytes > 0 && search.Pool.Stats.Bytes > 20_000,
                $"T-3b merge (15a): fixture saved with DiskCopy={savedUnit.DiskCopy}, LookupBytes={savedUnit.LookupBytes}, pooledBytes={search.Pool.Stats.Bytes}");

            // Push free room below Limit / 2 so neither measurement clamps at Limit / 2 (verifying pooled texts are not double-counted).
            const long part1Pad = 900 * 1024;
            search.Budget.Force(part1Pad);
            var roomUnpinned = search.FreeRetryRoomBytes(search.Limits.NamesReserveBytes, savedUnit);
            var pinned = sqlIdx.GetAndPin("CreditDb");
            long roomPinned;
            try
            {
                roomPinned = search.FreeRetryRoomBytes(search.Limits.NamesReserveBytes, savedUnit);
            }
            finally
            {
                sqlIdx.Unpin(pinned);
                search.Budget.Release(part1Pad);
            }
            check(roomUnpinned < limit / 2 && roomUnpinned == roomPinned,
                $"T-3b merge (15a): FreeRetryRoomBytes agrees below Limit/2 between Pins==0 and Pins==1 for evictable creditUnit with pooled texts & lookup arrays (unpinned={roomUnpinned}, pinned={roomPinned}, halfLimit={limit / 2})");

            search.Forget(sqlId);
            await search.Store.Idle();

            // Partially-leased HydratedOnly unit (with Definitions + Residual bytes): EvictHydrated skips it whenever ANY tier
            // is leased, so FreeRetryRoomBytes must equal the exact unevictable baseline under both Lease(Children) and Lease(Names).
            var bqId = Guid.NewGuid().ToString();
            search.HydratedOnlyForChecks(bqId, "ext-proj", "ext_ds");
            var bqIdx = search.IndexForChecks(bqId);
            var hBuilder = new ObjectTable.Builder();
            var hDef = "SELECT '" + new string('D', 2000) + "'";
            hBuilder.Text("ext_ds");
            hBuilder.Text("h_tbl");
            hBuilder.Text("h_col");
            hBuilder.Text("h_view");
            hBuilder.Text(hDef);
            hBuilder.Add("bqDataset", "bqDatasets", null, null, "ext_ds", null, false);
            var hTblAt = hBuilder.Add("bqTable", "bqTables", null, null, "h_tbl", null, false);
            hBuilder.Attach(hBuilder.Add("bqColumn", "bqColumns", null, null, "h_col", null, false), hTblAt, false);
            var hViewAt = hBuilder.Add("bqView", "bqViews", null, null, "h_view", null, false);
            hBuilder.SetDefinition(hViewAt, hDef, false);
            var hRaw = hBuilder.Build();
            var hTexts = new object?[hRaw.Texts.Count];
            for (var i = 0; i < hTexts.Length; i++)
                if (hRaw.Texts[i] is { } txt)
                    hTexts[i] = search.Pool.TryAcquire(txt, 0, out _, force: true, namesTier: i < hRaw.NameTextCount);
            var hTbl = hRaw.WithTexts(hTexts);
            var (hnb, hcb, hdb) = hTbl.ComputeTierStructuralBytes(null, true);
            var hBytes = hnb + hcb + hdb + 16_384;
            search.Budget.Force(hBytes);
            var hydrated = new DatabaseIndex("ext-proj", hTbl, hBytes, 1, 0, pooled: true) { Dataset = "ext_ds", HydratedOnly = true };
            bqIdx.Put(hydrated);
            // Push free room below Limit / 2 so evictable bytes directly change FreeRetryRoomBytes.
            const long pad = 900 * 1024;
            search.Budget.Force(pad);
            search.EvictionEnabled = false;
            var unevictableBaseline = search.FreeRetryRoomBytes();
            search.EvictionEnabled = true;
            var roomHydratedUnleased = search.FreeRetryRoomBytes();
            long roomHydratedChildLease, freedChildLease;
            bool childLeaseAll;
            using (hydrated.Lease(IndexLedgerTier.Children))
            {
                childLeaseAll = hydrated.Leased(IndexLedgerTier.All);
                roomHydratedChildLease = search.FreeRetryRoomBytes();
                freedChildLease = search.EvictBytes(1024 * 1024);
            }
            long roomHydratedNameLease, freedNameLease;
            bool nameLeaseAll;
            using (hydrated.Lease(IndexLedgerTier.Names))
            {
                nameLeaseAll = hydrated.Leased(IndexLedgerTier.All);
                roomHydratedNameLease = search.FreeRetryRoomBytes();
                freedNameLease = search.EvictBytes(1024 * 1024);
            }
            search.Budget.Release(pad);
            check(roomHydratedUnleased > unevictableBaseline && roomHydratedUnleased < limit / 2
                && childLeaseAll && roomHydratedChildLease == unevictableBaseline && freedChildLease == 0
                && nameLeaseAll && roomHydratedNameLease == unevictableBaseline && freedNameLease == 0,
                $"T-3b merge (15a): leased HydratedOnly unit matches unevictable baseline exactly under Lease(Children) and Lease(Names) (unleased={roomHydratedUnleased}, baseline={unevictableBaseline}, childLease={roomHydratedChildLease}/{childLeaseAll}/{freedChildLease}, nameLease={roomHydratedNameLease}/{nameLeaseAll}/{freedNameLease})");

            search.Forget(bqId);
            await search.Store.Idle();
        }

        // 15b. BigQueryReload.Unchanged (RoomGatedWhole) uses NamesReserveBytes floor + creditUnit (matching DueOnUseLocked)
        //      so Pass 1 does not loop rebuilding a LeftOut > 0 dataset when room above NamesReserveBytes <= NeededBytes.
        using (var folder = new TempFolder())
        {
            const long limit = 200_000; // NamesReserveBytes = 50_000; HeldBack + PendingDetailsHoldBack = 43_750 (gap = 6_250)
            using var search = Session(folder, memoryBytes: limit);
            var rng = new Random(42);
            var rawDef = new byte[1200];
            rng.NextBytes(rawDef);
            var viewDef = "SELECT '" + Convert.ToHexString(rawDef) + "'";
            var source = new Source();
            source.Add(Billing, "rg_ds", new Item("VIEW", "v1", 1_700_000_000_000, Columns: 1, Definition: viewDef));
            var id = Guid.NewGuid().ToString();

            // Hold budget so Free is ~51_500 (above NamesReserveBytes=50_000 for names/columns, below 50_000 + ~2_500 viewDef -> LeftOut = 1, RoomGatedWhole = true).
            const long initialPressure = 148_500;
            search.Budget.Force(initialPressure);
            await Build(search, source, id);
            await search.Store.Idle();
            search.Budget.Release(initialPressure);

            var idx = search.Held(id);
            var cutCopy = idx.Get(Billing + "\u0001rg_ds")!;
            check(cutCopy.LeftOut == 1 && cutCopy.Stub.RoomGatedWhole && cutCopy.NeededBytes > 0,
                $"T-3b merge (15b): fixture built as RoomGatedWhole with LeftOut={cutCopy.LeftOut}, RoomGatedWhole={cutCopy.Stub.RoomGatedWhole}, NeededBytes={cutCopy.NeededBytes}");

            // Choose pressure so FreeRetryRoomBytes(0, cutCopy) > NeededBytes (old buggy floor=0 would rebuild!)
            // while FreeRetryRoomBytes(NamesReserveBytes, cutCopy) <= NeededBytes (fixed floor=NamesReserveBytes skips rebuild!).
            var targetPressure = limit - search.Limits.NamesReserveBytes - cutCopy.NeededBytes + 200;
            search.Budget.Force(targetPressure);
            var roomNoFloor = search.FreeRetryRoomBytes(0, cutCopy);
            var roomNamesFloor = search.FreeRetryRoomBytes(search.Limits.NamesReserveBytes, cutCopy);
            source.TableCalls = 0;
            await Build(search, source, id);
            search.Budget.Release(targetPressure);
            check(roomNoFloor > cutCopy.NeededBytes && roomNamesFloor <= cutCopy.NeededBytes && source.TableCalls == 0,
                $"T-3b merge (15b): BigQueryReload.Unchanged uses NamesReserveBytes floor + creditUnit (roomNoFloor={roomNoFloor}, roomNamesFloor={roomNamesFloor}, need={cutCopy.NeededBytes}, tableCalls={source.TableCalls})");

            // Once pressure is released, room above NamesReserveBytes > NeededBytes -> Pass 1 rebuilds and recovers definitions!
            await Build(search, source, id);
            await search.Store.Idle();
            var recovered = idx.Get(Billing + "\u0001rg_ds")!;
            check(source.TableCalls > 0 && recovered.LeftOut == 0 && recovered.Stub.AllWhole,
                $"T-3b merge (15b): once room exceeds NeededBytes above NamesReserveBytes, Pass 1 recovers definitions (tableCalls={source.TableCalls}, leftOut={recovered.LeftOut}, allWhole={recovered.Stub.AllWhole})");

            search.Forget(id);
            await search.Store.Idle();
        }

        // 15c. Stub-only BigQuery dataset (Names cold) with stale/older-Created pending overlay MUST return "loading"
        //      (never stale overlay / "partial") while Names loads, then reject the stale overlay once Names attaches.
        using (var folder = new TempFolder())
        {
            using var search = Session(folder);
            search.ApplyDelay = TimeSpan.FromMinutes(1);
            search.ApplyMaxDelay = TimeSpan.FromMinutes(1);
            var source = new Source();
            source.Add(Billing, "stub_ov", new Item("TABLE", "orders", 2_000_000_000_000, Columns: 2, Description: "New table", ColPrefix: "new_col_"));
            var id = Guid.NewGuid().ToString();
            await Build(search, source, id);
            await search.Store.Idle();

            var idx = search.Held(id);
            var unit = idx.Get(Billing + "\u0001stub_ov")!;
            // Queue an older-Created (deleted/re-created) TableRead into pending overlay with a newer fetch number than slot listing.
            var staleFetch = search.Store.NextFetchNumber() + 5;
            search.TableRead(id, Billing, "stub_ov", "orders", MakeTable("orders", 1_000_000_000_000, "stale_deleted_col"), detailFetch: staleFetch);
            // Evict dataset to stub-only (Names + Children cold).
            idx.Evict(unit, IndexLedgerTier.Children);
            idx.Evict(unit, IndexLedgerTier.Names);
            check(unit.StubOnly, "T-3b merge (15c): dataset evicted to stub-only before lookup");

            // Hold part load so Wait: false returns while Names is loading.
            var holdGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var loadEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.BeforePartLoadForChecks = async (_, _, _, ct) => { loadEntered.TrySetResult(); await holdGate.Task.WaitAsync(ct); };

            var res3Loading = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "stub_ov", "orders"], Details: true)], Wait: false),
                Billing, search.HoverWaitBudget, CancellationToken.None);
            check(res3Loading.Answers[0].State == "loading" && res3Loading.Answers[0].Object is null && res3Loading.Answers[0].Items.Count == 0,
                $"T-3b merge (15c): stub-only 3-part lookup returns loading (never stale overlay) (state={res3Loading.Answers[0].State}, obj={res3Loading.Answers[0].Object?.Name}, items={res3Loading.Answers[0].Items.Count})");

            var res2Loading = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "stub_ov"], Prefix: "orders", Exact: true, Details: true)], Wait: false),
                Billing, search.HoverWaitBudget, CancellationToken.None);
            check(res2Loading.Answers[0].State == "loading" && res2Loading.Answers[0].Items.Count == 0,
                $"T-3b merge (15c): stub-only exact 2-part lookup returns loading (never unlisted stale overlay) (state={res2Loading.Answers[0].State}, items={res2Loading.Answers[0].Items.Count})");

            await loadEntered.Task.WaitAsync(Settle);
            holdGate.TrySetResult();
            var res3Ready = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "stub_ov", "orders"], Details: true)], Wait: true),
                Billing, search.HoverWaitBudget, CancellationToken.None);
            search.BeforePartLoadForChecks = null;
            check(res3Ready.Answers[0].State == "ready"
                && res3Ready.Answers[0].Items.Any(i => i.Name == "new_col_0")
                && !res3Ready.Answers[0].Items.Any(i => i.Name == "stale_deleted_col"),
                $"T-3b merge (15c): after Names loads, Created check rejects stale overlay and returns real held table (state={res3Ready.Answers[0].State}, cols={string.Join(',', res3Ready.Answers[0].Items.Select(i => i.Name))})");

            // 15d. Hot-Names + cold-Children with a winning pending overlay answers exact 2-part and 3-part WITHOUT loading cold Children
            //      and returns State == "ready" (not "partial" or "loading").
            // 15c's load may still be ending after its lookup found the parts attached. A lookup that joins it once Children is
            // evicted below is told they attached, finds them cold again and answers "loading".
            var loadDeadline = Environment.TickCount64 + (long)Settle.TotalMilliseconds;
            while (search.HasActiveColdLoadForChecks(id) && Environment.TickCount64 < loadDeadline) await Task.Delay(10);
            check(!search.HasActiveColdLoadForChecks(id), "T-3b merge (15d): 15c's load ended");
            var winTable = MakeTable("orders", 2_000_000_000_000, "overlay_col_a", "overlay_col_b");
            winTable.Description = "Overlay fresh desc";
            search.TableRead(id, Billing, "stub_ov", "orders", winTable, detailFetch: search.Store.NextFetchNumber() + 10);
            idx.Evict(unit, IndexLedgerTier.Children);
            check(unit.IsHot(IndexLedgerTier.Names) && !unit.IsHot(IndexLedgerTier.Children),
                "T-3b merge (15d): Names hot and Children cold with winning overlay");

            var loadStarts = 0;
            search.BeforePartLoadForChecks = (_, _, _, _) => { Interlocked.Increment(ref loadStarts); return Task.CompletedTask; };
            var ov2 = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "stub_ov"], Prefix: "orders", Exact: true, Details: true)], Wait: false),
                Billing, search.HoverWaitBudget, CancellationToken.None);
            var ov3 = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "stub_ov", "orders"], Details: true)], Wait: true),
                Billing, search.HoverWaitBudget, CancellationToken.None);
            search.BeforePartLoadForChecks = null;
            check(loadStarts == 0 && !unit.IsHot(IndexLedgerTier.Children)
                && ov2.Answers[0].State == "ready" && ov2.Answers[0].Items.Any(i => i.Name == "orders" && i.Description == "Overlay fresh desc")
                && ov3.Answers[0].State == "ready" && ov3.Answers[0].Object?.Detailed == true
                && ov3.Answers[0].Items.Any(i => i.Name == "overlay_col_a"),
                $"T-3b merge (15d): winning overlay on hot-Names/cold-Children skips Children load and returns ready (loads={loadStarts}, childHot={unit.IsHot(IndexLedgerTier.Children)}, s2={ov2.Answers[0].State}, s3={ov3.Answers[0].State})");

            // Non-exact 2-part list with details: true still loads cold Children for other objects in the dataset.
            var listAll = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "stub_ov"], Details: true)], Wait: true),
                Billing, search.HoverWaitBudget, CancellationToken.None);
            check(unit.IsHot(IndexLedgerTier.Children) && listAll.Answers[0].State == "ready",
                $"T-3b merge (15d): non-exact 2-part details list still loads cold Children (childHot={unit.IsHot(IndexLedgerTier.Children)}, state={listAll.Answers[0].State})");

            search.Forget(id);
            await search.Store.Idle();
        }
    }
}
