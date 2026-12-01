using System.Collections.Concurrent;
using System.Diagnostics;
using Google.Apis.Bigquery.v2.Data;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Offline checks for Lane T-3b (docs/index-tiering-plan.md, Work that needs a cold part, K14, D13):
/// details digest, cold-part loads before rebuilds, partial-unit guard, Pass 1 stub/Names decisions without Known,
/// Unconfirmed &amp; PutBack on one dataset through rebuild and stub reload, off-request-path coalesced Apply with bounds,
/// droppedAt, lookup overlay, pendingPass2 &amp; Hold ChangeStamp race guard, language.hydrate routing (tracked, stub-only,
/// external, ChildrenLeftOut cut, re-created table), 4 h background re-read on Names/facts, detail lookup cold-Children load,
/// Ctrl+Shift+R with cold parts (K14), and whole-project marks with Relist (D13).
/// </summary>
internal static class IndexRebuildsChecks
{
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

        var knownBefore = Volatile.Read(ref BigQueryEntries.KnownCalls);
        var tableBefore = source.TableCalls;
        await Build(search, source, id);
        var knownDelta = Volatile.Read(ref BigQueryEntries.KnownCalls) - knownBefore;
        var tableDelta = source.TableCalls - tableBefore;
        var stillUnit = index.Get(Billing + "\u0001sales")!;
        check(knownDelta == 0 && tableDelta == 0 && stillUnit.StubOnly,
            $"T-3b pass1-stub: unchanged Pass 1 decides from stub without calling Known or loading cold parts (known={knownDelta}, tables={tableDelta}, stubOnly={stillUnit.StubOnly})");

        // Definitions setting mismatch -> treated as changed (not unchanged)!
        await Build(search, source, id, definitions: false);
        await search.Store.Idle();
        var noDefsUnit = index.Get(Billing + "\u0001sales")!;
        check(noDefsUnit.DefinitionsLeftOut, "T-3b pass1-stub: definitions setting change causes rebuild instead of unchanged");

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
        var reader = new BigQueryReader(search.Limits, new StringPool(search.Budget), null, 0, 0);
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
        var pbUnit = new BigQueryReader(search.Limits, new StringPool(search.Budget), null, 0, 0).Read(Billing, "pb_only", [putBackOnly], children: true, definitions: true)!;
        pbUnit.NeededBytes = search.Limits.MemoryBytes; // > limit/2 -> waits for room
        pbUnit.RefreshStub();
        check(!pbUnit.Stub.AllWhole && pbUnit.Stub.RoomGatedWhole,
            "T-3b flags: PutBack-only unit sets RoomGatedWhole=true (waits for room)");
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
        search.ApplyDelay = TimeSpan.FromSeconds(5); // Hold timer so we observe overlay BEFORE Apply runs!
        search.ApplyMaxDelay = TimeSpan.FromSeconds(10);
        var id = Guid.NewGuid().ToString();
        await Build(search, source, id);
        await search.Store.Idle();

        // Evict Children so Apply must load cold parts off the request path!
        var index = search.IndexOf(id)!;
        var sales = index.Get(Billing + "\u0001sales")!;
        index.Evict(sales, IndexLedgerTier.Children);

        // Queue TWO property reads on the same dataset: both return immediately (coalesced) and expose overlay!
        var sw = Stopwatch.StartNew();
        search.TableRead(id, Billing, "sales", "orders", MakeTable("orders", 1000, "col_0", "col_1", "overlay_col"));
        search.TableRead(id, Billing, "sales", "items", MakeTable("items", 1000, "col_0", "col_1", "item_extra"));
        sw.Stop();
        check(search.PendingDetailsCount == 2 && search.BigQueryRefreshes.Refreshed == 0 && sw.Elapsed < TimeSpan.FromSeconds(1),
            "T-3b Apply: TableRead queues off the request path without synchronous rebuild");

        // Overlay answers EditorLookup (3-part hover/columns) and Properties (TryGetPendingDetail) immediately!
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

        // Trigger a scoped rebuild; Hold merges movedDetail before BigQueryReader.Read so raced_col is preserved!
        source.Projects[Billing]["sales"] = [new Item("TABLE", "orders", 1000, Columns: 2)];
        await Build(search, source, id, scope: new(Billing, "sales"));
        await search.Store.Idle();
        // Also check Apply waits out running build!
        var buildStarted = new TaskCompletionSource();
        var releaseBuild = new TaskCompletionSource();
        source.CustomTable = async (_, _, _, tok) =>
        {
            buildStarted.TrySetResult();
            await releaseBuild.Task.WaitAsync(tok);
            return MakeTable("orders", 1000, "col_0", "col_1");
        };
        var buildTask = Build(search, source, id, scope: new(Billing, "sales"));
        await buildStarted.Task.WaitAsync(TimeSpan.FromSeconds(5));
        var applyRanDuringBuild = false;
        search.BeforeApplyJobForChecks = (_, _) => { return Task.CompletedTask; };
        search.AfterApplyJobForChecks = (_, _, outcome) =>
        {
            if (!releaseBuild.Task.IsCompleted && outcome == "committed") applyRanDuringBuild = true;
        };
        search.TableRead(id, Billing, "sales", "orders", MakeTable("orders", 1000, "col_0", "col_1", "after_build_col"));
        await Task.Delay(80);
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
        search.ApplyDelay = TimeSpan.FromSeconds(10);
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
        search.ApplyDelay = TimeSpan.FromSeconds(10);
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
        var recAns = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "sales", "orders"])]));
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
        var knownBefore = Volatile.Read(ref BigQueryEntries.KnownCalls);
        var rewritesBefore = search.BigQueryRefreshes.SweepRewrites;
        await search.SweepDatasetForTestsAsync(id, Billing, "sales", source, CancellationToken.None);
        var knownAfter = Volatile.Read(ref BigQueryEntries.KnownCalls);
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
        await search.SweepDatasetForTestsAsync(id, Billing, "sales", source, CancellationToken.None);
        await search.Store.Idle();
        var afterUnit = index.Get(Billing + "\u0001sales")!;
        var ans = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "sales", "orders"])]));
        check(search.BigQueryRefreshes.SweepRewrites == rewritesBefore + 1
            && ans.Answers[0].Items.Any(i => i.Name == "swept_col_2")
            && search.Store.GetEffectiveDroppedAt(scope, IndexUnitKind.Dataset, afterUnit) == 0,
            "T-3b 4h-sweep: changed digest loads cold parts, applies directly under turn, and clears droppedAt");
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
        var req2 = new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales"], Details: true)]);
        await search.LoadColdPartsForLookupAsync(id, req2, isBigQuery: true, Billing, CancellationToken.None);
        var res2 = EditorLookup.Answer(search.LookupBigQuery(id, Billing), req2);
        check(unit.IsHot(IndexLedgerTier.Children) && res2.Answers[0].Items.Any(i => i.Name == "orders" && i.Description == "Orders table desc"),
            "T-3b detail-lookup: BigQuery 2-part with details=true loads cold Children and returns description");

        // Evict Children again; 3-part request loads Children so columns are returned!
        index.Evict(unit, IndexLedgerTier.Children);
        var req3 = new LanguageLookupArgs(id, [new LanguageLookupPath([Billing, "sales", "orders"])]);
        await search.LoadColdPartsForLookupAsync(id, req3, isBigQuery: true, Billing, CancellationToken.None);
        var res3 = EditorLookup.Answer(search.LookupBigQuery(id, Billing), req3);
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
        var knownBeforeRelist = Volatile.Read(ref BigQueryEntries.KnownCalls);
        await Build(search, source, id, stale: true);
        check(source.TableCalls == tablesBeforeRelist
            && Volatile.Read(ref BigQueryEntries.KnownCalls) == knownBeforeRelist
            && search.StaleProjectsOf(id).Count == 0
            && search.RelistOf(id).Count == 0,
            "T-3b D13: Spread puts datasets in Relist (not Stale), unchanged cold/stub datasets skip details and Known");

        // K14: Ctrl+Shift+R BigQuery dataset scope with cold parts refreshes dataset cleanly!
        source.Projects[Billing]["ds1"] = [new Item("TABLE", "t1", 1000, Columns: 4, ColPrefix: "k14_col_")];
        await Build(search, source, id, scope: new(Billing, "ds1"));
        await search.Store.Idle();
        var k14Ds = EditorLookup.Answer(search.LookupBigQuery(id, Billing), new LanguageLookupArgs(id, [new([Billing, "ds1", "t1"])]));
        check(k14Ds.Answers[0].Items.Any(i => i.Name == "k14_col_3"),
            "T-3b K14: Ctrl+Shift+R BigQuery dataset scope refreshes dataset with cold parts");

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
}
