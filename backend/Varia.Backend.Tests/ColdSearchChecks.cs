using System.Buffers.Binary;
using System.Text;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Cold search over encrypted SQLite blocks (docs/search-index.md, Searching cold parts).
/// Covers IPC lanes/validation, UTF-8 byte pre-filter equivalence (including dotted names, wildcards, raw UTF-16,
/// fuzzy, literal-free regexes, and non-ASCII case partners), boundedInput from scratch, hot-lease release,
/// stub skips, pinned-generation replacement, no-hit-twice dedup &amp; patching (hot+cold, cold+cold, computed columns),
/// stub-only multi-slice Names resolution without pooling, BigQuery column Type preservation, scope-wide sequential
/// ChildNames scan, 2 global FIFO scan slots, 4 live searches/connection cap, idle timer between calls, close/clear/disconnect,
/// and D15 onDisk notes for quick/explorer surfaces.
/// </summary>
internal static class ColdSearchChecks
{
    public const string Argument = "--cold-search-checks";
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 17 + 11))]);

    public static async Task RunAsync(Action<bool, string> check)
    {
        LanesAndSurfaceValidation(check);
        PreFilterUnitChecks(check);
        await PoolFifoChecksAsync(check);
        SlowPatternIsNotARefusedOne(check);
        await EndToEndColdSearchAsync(check);
        await EquivalenceAndSpecialCasesAsync(check);
        await MultiSliceStubNamesAndScopeScanAsync(check);
        await SsisAgentAndOversizedNamesColdChecksAsync(check);
        await DeclarationFilterColdParityAsync(check);
        await LifecycleCapIdleCloseAndClearAsync(check);
    }

    // ---- 1. Lanes, BothMethods, and surface validation ----

    private static void LanesAndSurfaceValidation(Action<bool, string> check)
    {
        using var sql = new SqlService();
        check(SqlService.MethodNames.Contains("explorer.search.more") && SqlService.MethodNames.Contains("explorer.search.close"),
            "T-5: SqlService announces explorer.search.more and explorer.search.close");
        check(sql.LaneOf("explorer.search.more") == RequestLane.Explorer && sql.LaneOf("explorer.search.close") == RequestLane.Control,
            $"T-5: explorer.search.more runs on Explorer lane and explorer.search.close on Control lane (more={sql.LaneOf("explorer.search.more")}, close={sql.LaneOf("explorer.search.close")})");
        check(Providers.BothMethods.Contains("explorer.search.more") && Providers.BothMethods.Contains("explorer.search.close"),
            "T-5: Providers.BothMethods includes explorer.search.more and explorer.search.close");

        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        var connId = Guid.NewGuid().ToString();
        service.IndexForChecks(connId);
        bool Rejects(string? surface)
        {
            try
            {
                service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Orders", Surface: surface), CancellationToken.None);
                return false;
            }
            catch (RequestException ex) { return ex.Code == "INVALID_PARAMS"; }
        }
        check(Rejects(new string('a', 49)) && Rejects("tab:" + new string('x', 45)) && Rejects("unknown") && Rejects("tab:") && Rejects(""),
            "T-5: invalid or >48-char surface values are rejected with INVALID_PARAMS");
        check(!Rejects(null) && !Rejects("quick") && !Rejects("explorer") && !Rejects("tab:abc-123") && !Rejects("tab:" + new string('x', 44)),
            "T-5: valid quick, explorer, and <=48-char tab: surfaces are accepted");
    }

    /// <summary>A valid pattern that takes too long says so of this server alone; one that cannot be searched for is refused for every server.</summary>
    private static void SlowPatternIsNotARefusedOne(Action<bool, string> check)
    {
        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost(), new ObjectIndexLimits { MatchTimeout = TimeSpan.FromTicks(1) });
        var connId = Guid.NewGuid().ToString();
        service.IndexForChecks(connId).Put(BuildSqlUnit(service.Budget, service.Pool, "SalesDb", b =>
            AddObj(b, "procedure", "storedProcedures", "dbo", "Slow", "CREATE PROC dbo.Slow AS SELECT '" + new string('a', 4_000_000) + "!';"), modules: 1));
        ObjectSearchResult Find(string text) => service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), text, In: "definitions", Regex: true), CancellationToken.None);
        var slow = Find("(a+)+$");
        var refused = Find("(a");
        check(slow is { Problem: not null, TimedOut: true, Partial: true, Hits.Count: 0 } && refused is { Problem: not null, TimedOut: null },
            $"a search tells a pattern that timed out from one that is not valid (slow={slow.Problem}, {slow.TimedOut}; refused={refused.TimedOut})");
    }

    // ---- 2. UTF-8 Pre-Filter unit checks & boundedInput scratch ----

    private static void PreFilterUnitChecks(Action<bool, string> check)
    {
        static ColdSearchPreFilter DefsFilter(string text, bool cs = false, bool rx = false, bool fuzzy = false) =>
            ColdSearchPreFilter.Create(new SearchQuery(text, cs, false, rx, true, true, null, null, 100, Fuzzy: fuzzy)).Definitions;
        static ColdSearchPreFilter NamesFilter(string text, bool cs = false, bool rx = false, bool fuzzy = false) =>
            ColdSearchPreFilter.Create(new SearchQuery(text, cs, false, rx, true, false, null, null, 100, Fuzzy: fuzzy)).Names;

        // Plain >= 3 ASCII chars.
        var plain = DefsFilter("Invoice");
        check(plain.Active && plain.MayMatchUtf8("SELECT * FROM dbo.invoice_lines"u8) && !plain.MayMatchUtf8("SELECT * FROM dbo.orders"u8),
            "T-5: plain UTF-8 pre-filter matches ASCII case-insensitively and rejects non-matching UTF-8");

        // < 3 chars, fuzzy (names), alternations, and literal-free regex bypass pre-filter.
        check(!DefsFilter("id").Active
            && !NamesFilter("Invoice", fuzzy: true).Active
            && !DefsFilter(@"\d+[a-z]+", rx: true).Active
            && !DefsFilter("foo|bar", rx: true).Active,
            "T-5: <3-char runs, fuzzy searches, alternations, and literal-free regexes bypass UTF-8 pre-filter");

        // Regex with required literal.
        var rx = DefsFilter(@"CREATE\s+PROC\w*dbo\.Orders", rx: true);
        check(rx.Active && rx.MayMatchUtf8("create  procedure dbo.orders"u8) && !rx.MayMatchUtf8("SELECT 1"u8),
            "T-5: regex pre-filter extracts longest required ASCII literal");

        // Dotted & wildcard splitting for Names/Children.
        var dotted = NamesFilter("Customers.Id");
        check(dotted.Active && dotted.MayMatchUtf8("Customers"u8) && !dotted.MayMatchUtf8("Orders"u8),
            "T-5: dotted name search splits on dots and picks the longest >=3-char run (Customers)");
        var wild = NamesFilter("*Order*Total*");
        check(wild.Active && wild.FullRun == "Order" && wild.MayMatchUtf8("OrderTotalAmount"u8) && wild.MayMatchUtf8("OrderDate"u8) && !wild.MayMatchUtf8("CustomerName"u8),
            "T-5: wildcard name search splits on * and ? and uses longest >=3-char run");

        // Non-ASCII case partners: U+017F (ſ, Latin small long s) and U+212A (K, Kelvin sign).
        var longSUtf8 = Encoding.UTF8.GetBytes("proce\u017Fs_order");
        var kelvinUtf8 = Encoding.UTF8.GetBytes("chec\u212A_item");
        var rxLongS = DefsFilter("process", rx: true);
        var rxKelvin = DefsFilter("check", rx: true);
        var plainLongS = DefsFilter("process");
        var dotNetRxLongS = System.Text.RegularExpressions.Regex.IsMatch("proce\u017Fs_order", "process", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        var dotNetRxKelvin = System.Text.RegularExpressions.Regex.IsMatch("chec\u212A_item", "check", System.Text.RegularExpressions.RegexOptions.IgnoreCase);
        var dotNetPlainLongS = "proce\u017Fs_order".Contains("process", StringComparison.OrdinalIgnoreCase);
        check((!dotNetRxLongS || rxLongS.MayMatchUtf8(longSUtf8))
            && (!dotNetRxKelvin || rxKelvin.MayMatchUtf8(kelvinUtf8))
            && (!dotNetPlainLongS || plainLongS.MayMatchUtf8(longSUtf8)),
            $"T-5: non-ASCII case partners (s/ſ rx={dotNetRxLongS}, k/K rx={dotNetRxKelvin}, s/ſ plain={dotNetPlainLongS}) are never falsely rejected by UTF-8 pre-filter");

        // Pure-ASCII block still checks the full needle (not split on 's' or 'k').
        check(!rxLongS.MayMatchUtf8("proce_order"u8) && !rxKelvin.MayMatchUtf8("chec_item"u8),
            "T-5: pure-ASCII blocks check the full literal without splitting on non-ASCII case partners");

        // Plain wildcard queries execute as RegexOptions.IgnoreCase, so s/ſ and k/K must match via both MayMatchUtf8 and MatchesString.
        var wildLongS = DefsFilter("process*");
        var wildKelvin = DefsFilter("*check*");
        check((!dotNetRxLongS || (wildLongS.MayMatchUtf8(longSUtf8) && wildLongS.MatchesString("proce\u017Fs_order")))
            && (!dotNetRxKelvin || (wildKelvin.MayMatchUtf8(kelvinUtf8) && wildKelvin.MatchesString("chec\u212A_item"))),
            "T-5: plain wildcard pre-filter uses regex case-partner table for UTF-8 and MatchesString (s/ſ, k/K)");

        // Regex pre-filter edge cases: char-class subtraction, octal/backref escapes, inline comments before quantifiers, unclosed groups, \c] control escapes, \c\(?x).
        check(!DefsFilter("[a-z-[b]]foo", rx: true).Active
            && !DefsFilter(@"\061foo", rx: true).Active
            && !DefsFilter("(foo)(?#c)?", rx: true).Active
            && !DefsFilter("(foo", rx: true).Active
            && !DefsFilter(@"[\c]]foo", rx: true).Active
            && !DefsFilter(@"((?'a'[\c])])foo)?", rx: true).Active
            && !DefsFilter(@"\c\(?x)foo bar", rx: true).Active,
            "T-5: regex pre-filter safely bypasses char-class subtraction, octal escapes, (?#...) comments, unclosed groups, \\c] control escapes, and \\c\\(?x)");

        // Corrupt packed dates return false cleanly (never throwing IndexFileRefused).
        check(!InSlotStubNames.TryUnpackDate((3L << 62) | 123L, out _)
            && !InSlotStubNames.TryUnpackDate(DateTime.MaxValue.Ticks + 1, out _)
            && InSlotStubNames.TryUnpackDate(IndexFileUnit.Pack(DateTime.UtcNow), out _),
            "T-5: TryUnpackDate rejects invalid ticks/kind without throwing");

        // ColdSearchPool Scratch fits IndexStore.MostSealedBlock in BufferA and exact IndexUnitCodec.MaxBlockBytes (4 MiB) for codec==1 unframing within 8 MiB total.
        var slotPool = new ColdSearchPool();
        using var checkSlot = slotPool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None).GetAwaiter().GetResult()!;
        check(ColdSearchPool.BufferABytes >= IndexStore.MostSealedBlock
            && checkSlot.Scratch.Length == ColdSearchPool.SlotScratchBytes
            && checkSlot.UnframeDestFor(ColdSearchPool.HalfScratchBytes).Length == IndexUnitCodec.MaxBlockBytes,
            $"T-5: ColdSearchSlot unified 8 MiB scratch fits MostSealedBlock ({IndexStore.MostSealedBlock} B) and exact MaxBlockBytes ({IndexUnitCodec.MaxBlockBytes} B)");

        // SearchMatcher.Prepare uses caller-supplied scratch for WholeWord regex without growing matcher's own field.
        var (matcher, problem) = SearchMatcher.Create("Total", caseSensitive: false, wholeWord: true, regex: true, timeout: TimeSpan.FromSeconds(1));
        var scratch = new char[256];
        var prepared = matcher!.Prepare("SELECT Total FROM dbo.Sales".AsSpan(), scratch);
        check(problem is null && matcher.NeedsBounded && prepared.Length == 29 && matcher.FindPrepared(prepared, 0, out var at, out var len) && at == 7 && len == 5,
            "T-5: SearchMatcher.Prepare(text, scratch) matches WholeWord regex using caller's scan scratch");
    }

    // ---- 3. Global 2-slot ColdSearchPool FIFO arrival order ----

    private static async Task PoolFifoChecksAsync(Action<bool, string> check)
    {
        var pool = new ColdSearchPool();
        var s1 = await pool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
        var s2 = await pool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
        check(s1 is not null && s2 is not null && !ReferenceEquals(s1, s2) && pool.ActiveSlots == 2 && pool.AllocatedBytes == 16 * 1024 * 1024,
            "T-5: ColdSearchPool grants up to 2 concurrent 8 MiB scratch slots (16 MiB total)");

        var order = new List<int>();
        var t3 = Task.Run(async () =>
        {
            var slot = await pool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
            lock (order) order.Add(3);
            return slot;
        });
        SpinWait.SpinUntil(() => pool.WaitingCount >= 1, 2_000);
        var t4 = Task.Run(async () =>
        {
            var slot = await pool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
            lock (order) order.Add(4);
            return slot;
        });
        SpinWait.SpinUntil(() => pool.WaitingCount >= 2, 2_000);

        var timedOut = await pool.AcquireAsync(TimeSpan.FromMilliseconds(30), CancellationToken.None);
        check(timedOut is null, "T-5: waiter whose call budget expires before a slot frees returns null cleanly");

        s1!.Dispose();
        var s3 = await t3;
        s2!.Dispose();
        var s4 = await t4;
        s3!.Dispose();
        s4!.Dispose();
        check(order.SequenceEqual([3, 4]) && pool.WaitingCount == 0 && pool.ActiveSlots == 0,
            "T-5: ColdSearchPool serves waiting scans in strict arrival order: " + string.Join(",", order));
    }

    // ---- 4. End-to-end cold search: Definitions, Children, Stubs, No Hit Twice, Patches, D15, Pinned Gen ----

    private static async Task EndToEndColdSearchAsync(Action<bool, string> check)
    {
        using var dir = new TempFolder("t5-e2e");
        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        service.EvictionEnabled = true;
        service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
        await service.Store.WaitAsync(CancellationToken.None);

        var connId = Guid.NewGuid().ToString();
        var scope = IndexStoreScope.SqlServer("srv-t5", "sa", ownDatabase: false)!;
        var conn = service.IndexForChecks(connId, scope);

        var sales = BuildSqlUnit(service.Budget, service.Pool, "SalesDb", b =>
        {
            var cust = AddObj(b, "table", "tables", "dbo", "Customers");
            AddChild(b, cust, "column", "columns", "CustomerId");
            AddChild(b, cust, "column", "columns", "TotalPrice", "([Qty] * [UnitPrice] + dbo.InvoiceCalc([TotalPrice]))");
            AddObj(b, "procedure", "storedProcedures", "dbo", "GetInvoice", "CREATE PROC dbo.GetInvoice AS SELECT dbo.InvoiceCalc(1), 'Invoice';");
            AddObj(b, "procedure", "storedProcedures", "dbo", "RebuildLedger", "CREATE PROC dbo.RebuildLedger AS SELECT dbo.InvoiceCalc(2);");
            AddObj(b, "view", "views", "dbo", "vInvoiceSummary");
        }, modules: 3);
        sales.Number = service.Store.ReadNumber();
        conn.Put(sales);

        var archive = BuildSqlUnit(service.Budget, service.Pool, "ArchiveDb", b =>
        {
            var ord = AddObj(b, "table", "tables", "dbo", "ArchiveOrders");
            AddChild(b, ord, "column", "columns", "ArchiveInvoiceId");
            AddObj(b, "procedure", "storedProcedures", "dbo", "ArchiveInvoiceProc", "CREATE PROC dbo.ArchiveInvoiceProc AS SELECT dbo.InvoiceCalc(3), 'ArchiveInvoiceProc';");
            AddObj(b, "procedure", "storedProcedures", "dbo", "ArchiveOnlyBody", "CREATE PROC dbo.ArchiveOnlyBody AS SELECT dbo.InvoiceCalc(4);");
        }, modules: 2);
        archive.Number = service.Store.ReadNumber();
        conn.Put(archive);

        var noDefs = BuildSqlUnit(service.Budget, service.Pool, "NoDefsDb", b =>
        {
            AddObj(b, "table", "tables", "dbo", "PlainTable");
        }, modules: 0);
        noDefs.Number = service.Store.ReadNumber();
        conn.Put(noDefs);

        await service.Store.Idle();

        // Evict SalesDb Definitions + Children (Names stays hot), ArchiveDb + NoDefsDb all the way to stub-only.
        conn.Evict(sales, IndexLedgerTier.Definitions);
        conn.Evict(sales, IndexLedgerTier.Children);
        conn.Evict(archive, IndexLedgerTier.Definitions);
        conn.Evict(archive, IndexLedgerTier.Children);
        conn.Evict(archive, IndexLedgerTier.Names);
        conn.Evict(noDefs, IndexLedgerTier.Definitions);
        conn.Evict(noDefs, IndexLedgerTier.Children);
        conn.Evict(noDefs, IndexLedgerTier.Names);

        check(!sales.IsHot(IndexLedgerTier.Definitions) && !sales.IsHot(IndexLedgerTier.Children) && sales.IsHot(IndexLedgerTier.Names)
            && archive.StubOnly && noDefs.StubOnly,
            "T-5: evicted SalesDb Defs+Children and ArchiveDb+NoDefsDb to stub-only");

        // D15: quick and explorer surfaces NEVER open a cold scan and report the right onDisk note!
        var quickRes = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Invoice", In: "names", Surface: "quick"), CancellationToken.None);
        var explorerDefs = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "InvoiceCalc", In: "definitions", Surface: "explorer"), CancellationToken.None);
        var explorerCols = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "CustomerId", In: "names", Kinds: ["column"], Database: "SalesDb", Surface: "explorer"), CancellationToken.None);
        check(quickRes.Cold is null && quickRes.OnDisk == "objects"
            && explorerDefs.Cold is null && explorerDefs.OnDisk == "definitions"
            && explorerCols.Cold is null && explorerCols.OnDisk == "columns",
            $"T-5: D15 quick/explorer never start cold scan and report onDisk (quick={quickRes.OnDisk}, defs={explorerDefs.OnDisk}, cols={explorerCols.OnDisk})");

        // Tab search for "Invoice":
        var budgetBefore = service.Budget.Used;
        var hot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Invoice", In: "all", Surface: "tab:main"), CancellationToken.None);
        check(!sales.Leased(IndexLedgerTier.Names) && !sales.Leased(IndexLedgerTier.Children) && !sales.Leased(IndexLedgerTier.Definitions),
            "T-5: hot-phase leases are dropped before explorer.search returns");
        check(hot.Cold is not null && hot.OnDisk is null && hot.Hits.Any(h => h.Object.Name == "GetInvoice" && h.PatchKey is not null),
            "T-5: tab: search returns Cold state and PatchKey on hot hits that may be patched by cold Definitions");

        var (coldHits, patches, coldTotalAdded, partial) = await DrainColdAsync(service, connId, hot.Cold!.SearchId);
        check(!partial, "T-5: cold scan completed cleanly without partial flag");
        check(archive.StubOnly && noDefs.StubOnly && service.Budget.Used == budgetBefore,
            $"T-5: stub-only units stayed stub-only and scratch never pooled into IndexBudget (before={budgetBefore}, after={service.Budget.Used})");

        // GetInvoice was PATCHED, NOT duplicated in coldHits!
        var getInvoiceHot = hot.Hits.Single(h => h.Object.Name == "GetInvoice");
        var getInvoicePatched = patches.Any(p => p.Key == getInvoiceHot.PatchKey && p.Definition.Preview.Contains("Invoice", StringComparison.OrdinalIgnoreCase));
        check(getInvoicePatched && !coldHits.Any(h => h.Object.Name == "GetInvoice"),
            "T-5: hot Names hit matched in cold Definitions is patched in place, never duplicated");

        // ArchiveInvoiceProc (stub-only) was emitted once in cold Names AND patched by cold Definitions!
        var archiveProcs = coldHits.Where(h => h.Object.Name == "ArchiveInvoiceProc").ToList();
        check(archiveProcs.Count == 1 && archiveProcs[0].PatchKey is not null
            && patches.Any(p => p.Key == archiveProcs[0].PatchKey && p.Definition.Preview.Contains("Invoice", StringComparison.OrdinalIgnoreCase)),
            "T-5: stub-only unit hit in both cold Names and cold Definitions is emitted once and patched");

        // All expected cold hits found with zero duplicate serverHitKeys!
        var allHits = hot.Hits.Concat(coldHits).ToList();
        var uniqueKeys = allHits.Select(IndexSearch.HitIdentityKey).Distinct(StringComparer.Ordinal).Count();
        check(uniqueKeys == allHits.Count
            && coldHits.Any(h => h.Object.Name == "RebuildLedger" && h.Definition is not null)
            && coldHits.Any(h => h.Object.Name == "TotalPrice" && h.Definition is not null)
            && coldHits.Any(h => h.Object.Name == "ArchiveInvoiceId")
            && coldHits.Any(h => h.Object.Name == "ArchiveOnlyBody" && h.Definition is not null),
            $"T-5: all expected cold hits found with zero duplicate serverHitKeys ({uniqueKeys}/{allHits.Count}, coldTotalAdded={coldTotalAdded})");

        // Computed column matching BOTH cold Children AND cold Definitions ("TotalPrice"): emitted ONCE and patched!
        var compHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "TotalPrice", In: "all", Surface: "tab:comp"), CancellationToken.None);
        var (compCold, compPatches, compTotal, _) = await DrainColdAsync(service, connId, compHot.Cold!.SearchId);
        var compRows = compCold.Where(h => h.Object.Name == "TotalPrice").ToList();
        check(compRows.Count == 1 && compTotal == 1 && compRows[0].PatchKey is not null
            && compPatches.Any(p => p.Key == compRows[0].PatchKey && p.Definition.Preview.Contains("TotalPrice", StringComparison.Ordinal)),
            $"T-5: computed column in both cold Children and cold Definitions is emitted once and patched (rows={compRows.Count}, total={compTotal}, patches={compPatches.Count})");

        // Hot cap drop check: hot hit NOT sent (Limit: 1) must NOT produce a duplicate cold row OR an orphaned patch!
        var capHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Invoice", In: "all", Limit: 1, Surface: "tab:cap"), CancellationToken.None);
        check(capHot.Hits.Count == 1 && capHot.Total == 2, $"T-5: capped hot search sent 1 of 2 hot hits (sent={capHot.Hits.Count}, total={capHot.Total})");
        var (capCold, capPatches, _, _) = await DrainColdAsync(service, connId, capHot.Cold!.SearchId);
        var unsentHotName = capHot.Hits[0].Object.Name == "GetInvoice" ? "vInvoiceSummary" : "GetInvoice";
        check(!capCold.Any(h => h.Object.Name == unsentHotName)
            && capPatches.All(p => capHot.Hits.Any(h => h.PatchKey == p.Key) || capCold.Any(h => h.PatchKey == p.Key)),
            "T-5: unsent hot hit is neither duplicated by cold Definitions nor patched");

        // Scope filter chip check: Database = "SalesDb" skips ArchiveDb completely!
        var scopedHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "InvoiceCalc", In: "definitions", Database: "SalesDb", Surface: "tab:scope"), CancellationToken.None);
        check(scopedHot.Cold is { UnitsTotal: 1 }, $"T-5: database chip walks only matching stub (unitsTotal={scopedHot.Cold?.UnitsTotal})");
        var (scopedCold, _, _, _) = await DrainColdAsync(service, connId, scopedHot.Cold!.SearchId);
        check(scopedCold.All(h => h.Object.Database == "SalesDb") && scopedCold.Count == 3,
            $"T-5: database chip returns only SalesDb cold hits ({scopedCold.Count})");

        // Pinned generation replaced mid-scan -> skipped & marked partial!
        // The writer can take longer than the idle timeout under load. Test idle expiry separately
        // in LifecycleCapIdleCloseAndClearAsync and require the scan to account for the pinned unit here.
        var salesV2 = BuildSqlUnit(service.Budget, service.Pool, "SalesDb", b =>
        {
            AddObj(b, "procedure", "storedProcedures", "dbo", "NewProc", "CREATE PROC dbo.NewProc AS SELECT 1;");
        }, modules: 1);
        salesV2.Number = service.Store.ReadNumber();
        service.Limits.ColdIdleTimeout = TimeSpan.Zero;
        var pinnedGeneration = sales.Generation;
        var pinHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "InvoiceCalc", In: "definitions", Database: "SalesDb", Surface: "tab:pin"), CancellationToken.None);
        check(pinnedGeneration > 0 && pinHot.Cold is { UnitsTotal: 1 }, "T-5: search starts with one saved SalesDb unit");
        conn.Put(salesV2);
        await service.Store.Idle();
        check(salesV2.DiskCopy == IndexDiskCopy.Saved && salesV2.Generation > pinnedGeneration,
            $"T-5: replacement saved before first batch (before={pinnedGeneration}, after={salesV2.Generation}, copy={salesV2.DiskCopy})");
        var (pinHits, pinPatches, pinAdded, pinPartial) = await DrainColdAsync(service, connId, pinHot.Cold!.SearchId,
            batch => check(batch is { UnitsDone: 1, UnitsTotal: 1 },
                $"T-5: scan accounted for the pinned unit (units={batch.UnitsDone}/{batch.UnitsTotal}, elapsed={batch.ElapsedMs}ms)"));
        check(pinPartial && pinHits.Count == 0 && pinPatches.Count == 0 && pinAdded == 0,
            "T-5: unit whose pinned generation was replaced mid-scan is skipped and marks search partial");
    }

    // ---- 5. Pre-filter equivalence vs full scan + BigQuery column Type + raw UTF-16 + non-ASCII ----

    private static async Task EquivalenceAndSpecialCasesAsync(Action<bool, string> check)
    {
        using var dir = new TempFolder("t5-equiv");
        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        service.EvictionEnabled = true;
        service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
        await service.Store.WaitAsync(CancellationToken.None);

        var connId = Guid.NewGuid().ToString();
        var scope = IndexStoreScope.BigQuery("acct-t5@example.com")!;
        var conn = service.IndexForChecks(connId, scope);

        var entries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, "Customers", 1_700_000_000_000L, null,
                Detail: new BigQueryDetail(null, 1_700_000_000_000L, null, [
                    new("Id", false, "INT64", false, null),
                    new("CustomerEmail", false, "STRING", true, null)
                ])),
            new("bqTable", "bqTables", null, "Billing", 1_700_000_000_000L, null,
                Detail: new BigQueryDetail(null, 1_700_000_000_000L, null, [
                    new("Amount", false, "NUMERIC", false, null)
                ])),
            new("bqView", "bqViews", null, "vLongS", 1_700_000_000_000L, null,
                Detail: new BigQueryDetail(null, 1_700_000_000_000L, "SELECT 'proce\u017Fs_order' AS a, 'chec\u212A_item' AS b", [])),
            new("bqView", "bqViews", null, "vRawUtf16", 1_700_000_000_000L, null,
                Detail: new BigQueryDetail(null, 1_700_000_000_000L, "SELECT '\uD800RawNeedleToken' AS x", []))
        };
        var ds = new BigQueryReader(service.Limits, service.Pool, null).Read("proj1", "ds_sales", entries, children: true, definitions: true)!;
        ds.Number = service.Store.ReadNumber();
        conn.Put(ds);
        await service.Store.Idle();

        conn.Evict(ds, IndexLedgerTier.Definitions);
        conn.Evict(ds, IndexLedgerTier.Children);

        var queries = new (string Label, ObjectSearchArgs Args)[]
        {
            ("dotted child Customers.Id", new(connId, Guid.NewGuid().ToString(), "Customers.Id", In: "names", Surface: "tab:eq1")),
            ("wildcard *Email*", new(connId, Guid.NewGuid().ToString(), "*Email*", In: "names", Surface: "tab:eq2")),
            ("short <3 chars id", new(connId, Guid.NewGuid().ToString(), "Id", In: "names", Surface: "tab:eq3")),
            ("regex long-s process", new(connId, Guid.NewGuid().ToString(), "process", Regex: true, In: "definitions", Surface: "tab:eq4")),
            ("regex kelvin check", new(connId, Guid.NewGuid().ToString(), "check", Regex: true, In: "definitions", Surface: "tab:eq5")),
            ("raw UTF-16 block", new(connId, Guid.NewGuid().ToString(), "RawNeedleToken", In: "definitions", Surface: "tab:eq6")),
            ("fuzzy name", new(connId, Guid.NewGuid().ToString(), "CustmerEmail", Match: "fuzzy", In: "names", Surface: "tab:eq7")),
            ("project name match", new(connId, Guid.NewGuid().ToString(), "proj1", In: "names", Surface: "tab:eq8")),
            ("H14 dot-free regex parent table Billing\\W", new(connId, Guid.NewGuid().ToString(), @"Billing\W", Regex: true, In: "names", Surface: "tab:eq9")),
            ("H14 dot-free regex parent schema ^ds_sales", new(connId, Guid.NewGuid().ToString(), "^ds_sales", Regex: true, In: "names", Surface: "tab:eq10"))
        };

        foreach (var phase in new[] { "hot-names", "stub-only" })
        {
            if (phase == "stub-only") conn.Evict(ds, IndexLedgerTier.Names);
            foreach (var (label, args) in queries)
            {
                service.BypassColdPreFilterForTests = false;
                var aHot = service.Search(args, CancellationToken.None);
                var (aCold, aPatch, aTotal, _) = aHot.Cold is not null ? await DrainColdAsync(service, connId, aHot.Cold.SearchId) : ([], [], 0, false);

                service.BypassColdPreFilterForTests = true;
                var bHot = service.Search(args, CancellationToken.None);
                var (bCold, bPatch, bTotal, _) = bHot.Cold is not null ? await DrainColdAsync(service, connId, bHot.Cold.SearchId) : ([], [], 0, false);
                service.BypassColdPreFilterForTests = false;

                var aKeys = aHot.Hits.Concat(aCold).Select(IndexSearch.HitIdentityKey).Order(StringComparer.Ordinal).ToArray();
                var bKeys = bHot.Hits.Concat(bCold).Select(IndexSearch.HitIdentityKey).Order(StringComparer.Ordinal).ToArray();
                check(aKeys.SequenceEqual(bKeys) && aTotal == bTotal && aPatch.Count == bPatch.Count,
                    $"T-5: pre-filter equivalence ({phase}, {label}): filtered={aKeys.Length} full={bKeys.Length}");

                if (label == "dotted child Customers.Id")
                {
                    var idHit = aHot.Hits.Concat(aCold).FirstOrDefault(h => h.Object.Kind == "bqColumn" && h.Object.Name == "Id");
                    check(idHit is { Type: "INT64" }, $"T-5: BigQuery cold column hit preserves Type from Children range 1 ({phase}: hot={aHot.Hits.Count}, cold={aCold.Count}, coldObj={aHot.Cold is not null}, disk={ds.DiskCopy}, gen={ds.Generation}, found={idHit is not null}, type={idHit?.Type})");
                }
                if (label == "H14 dot-free regex parent table Billing\\W")
                {
                    var amountHit = aHot.Hits.Concat(aCold).FirstOrDefault(h => h.Object.Kind == "bqColumn" && h.Object.Name == "Amount");
                    check(amountHit is not null, $"H14: dot-free regex targeting parent table finds cold ChildNames column ({phase}: hot={aHot.Hits.Count}, cold={aCold.Count})");
                }
                if (label == "H14 dot-free regex parent schema ^ds_sales")
                {
                    var amountHit = aHot.Hits.Concat(aCold).FirstOrDefault(h => h.Object.Kind == "bqColumn" && h.Object.Name == "Amount");
                    check(amountHit is not null, $"H14: dot-free regex targeting parent schema finds cold ChildNames column ({phase}: hot={aHot.Hits.Count}, cold={aCold.Count})");
                }
            }
        }
    }

    // ---- 6. Stub-only multi-slice Names (>8 blocks) + scope-wide ChildNames scan (>32 units) ----

    private static async Task MultiSliceStubNamesAndScopeScanAsync(Action<bool, string> check)
    {
        using var dir = new TempFolder("t5-multi");
        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        service.EvictionEnabled = true;
        service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
        await service.Store.WaitAsync(CancellationToken.None);

        var connId = Guid.NewGuid().ToString();
        var scope = IndexStoreScope.SqlServer("srv-multi", "sa", ownDatabase: false)!;
        var conn = service.IndexForChecks(connId, scope);

        // Build a unit with > 8 Names blocks (~14,000 random-suffix names -> > 1 MiB compressed Names = > 8 blocks).
        var rng = new Random(42);
        var bigUnit = BuildSqlUnit(service.Budget, service.Pool, "BigNamesDb", b =>
        {
            var chars = new char[48];
            for (var i = 0; i < 14_000; i++)
            {
                for (var c = 0; c < chars.Length; c++) chars[c] = (char)('a' + rng.Next(26));
                var name = $"T_{i:D5}_{new string(chars)}";
                AddObj(b, "table", "tables", "dbo", name);
            }
            AddObj(b, "procedure", "storedProcedures", "dbo", "LastMultiBlockProc", "CREATE PROC dbo.LastMultiBlockProc AS SELECT 'MultiBlockDefNeedle';");
            var mt = AddObj(b, "table", "tables", "dbo", "MultiParentTbl");
            AddChild(b, mt, "column", "columns", "MultiChildCol");
        }, modules: 1);
        bigUnit.Number = service.Store.ReadNumber();
        conn.Put(bigUnit);
        await service.Store.Idle();
        conn.Evict(bigUnit, IndexLedgerTier.Definitions);
        conn.Evict(bigUnit, IndexLedgerTier.Children);
        conn.Evict(bigUnit, IndexLedgerTier.Names);
        check(bigUnit.StubOnly, "T-5: BigNamesDb evicted to stub-only");

        // Definitions-only search on BigNamesDb: streams needed entries across slices via StubNamesStreamer without pooling or holding raw Names!
        var multiDefHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "MultiBlockDefNeedle", In: "definitions", Database: "BigNamesDb", Surface: "tab:multi"), CancellationToken.None);
        var (multiDefCold, _, _, multiPartial) = await DrainColdAsync(service, connId, multiDefHot.Cold!.SearchId);
        check(!multiPartial && multiDefCold.Any(h => h.Object.Name == "LastMultiBlockProc") && bigUnit.StubOnly,
            $"T-5: stub-only unit with multi-block Names finishes Definitions across slices via streaming resolver without pooling (hits={multiDefCold.Count})");

        // Dotted ChildNames search on stub-only BigNamesDb: streams needed parent entries across slices without holding RawCopy!
        var multiChildHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "MultiParentTbl.MultiChildCol", In: "names", Kinds: ["column"], Database: "BigNamesDb", Surface: "tab:multi-child"), CancellationToken.None);
        var (multiChildCold, _, _, multiChildPartial) = await DrainColdAsync(service, connId, multiChildHot.Cold!.SearchId);
        check(!multiChildPartial && multiChildCold.Any(h => h.Object.Name == "MultiChildCol" && h.Object.Parent?.Name == "MultiParentTbl") && bigUnit.StubOnly,
            $"T-5: stub-only unit with multi-block Names finishes dotted ChildNames across slices via streaming resolver (hits={multiChildCold.Count})");

        // Empty hot saved unit (0 objects) MUST NOT trigger bogus D15 onDisk notes or pointless cold scans!
        var emptyUnit = BuildSqlUnit(service.Budget, service.Pool, "EmptyHotDb", _ => { }, modules: 0);
        emptyUnit.Number = service.Store.ReadNumber();
        conn.Put(emptyUnit);
        await service.Store.Idle();
        var emptyQuick = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Nothing", Database: "EmptyHotDb", Surface: "quick"), CancellationToken.None);
        var emptyTab = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Nothing", Database: "EmptyHotDb", Surface: "tab:empty"), CancellationToken.None);
        check(emptyQuick.OnDisk is null && emptyTab.Cold is null,
            $"T-5: empty hot saved unit produces no bogus D15 onDisk note ({emptyQuick.OnDisk ?? "null"}) and no cold scan ({emptyTab.Cold is not null})");

        // Scope-wide ChildNames sequential scan (> 32 units without chip).
        for (var u = 0; u < 36; u++)
        {
            var dbName = $"ScopeDb_{u:D2}";
            var colName = u == 35 ? "NeedleScopeColumn" : $"Col_{u}";
            var unit = BuildSqlUnit(service.Budget, service.Pool, dbName, b =>
            {
                var t = AddObj(b, "table", "tables", "dbo", $"Tbl_{u}");
                AddChild(b, t, "column", "columns", colName);
            }, modules: 0);
            unit.Number = service.Store.ReadNumber();
            conn.Put(unit);
        }
        await service.Store.Idle();
        for (var u = 0; u < 36; u++)
            if (conn.Get($"ScopeDb_{u:D2}") is { } du) conn.Evict(du, IndexLedgerTier.Children);

        var scopeHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "NeedleScopeColumn", In: "names", Kinds: ["column"], Surface: "tab:scope36"), CancellationToken.None);
        var (scopeCold, _, _, scopePartial) = await DrainColdAsync(service, connId, scopeHot.Cold!.SearchId);
        check(!scopePartial && scopeCold.Count == 1 && scopeCold[0].Object is { Database: "ScopeDb_35", Name: "NeedleScopeColumn" },
            $"T-5: >32-unit scope-wide sequential ChildNames scan finds target column (count={scopeCold.Count})");

        // Scope-wide ChildNames scan with a tiny byte slice budget that expires mid-SQL-batch MUST still scan all 36 units!
        using var tinyDir = new TempFolder("t5-tiny-scope");
        using var tinyService = new ObjectSearchService(new FreshnessChecks.ProfileHost(), new ObjectIndexLimits { ColdSliceBytes = 128 });
        tinyService.EvictionEnabled = true;
        tinyService.Store.Configure(new IndexStoreConfigureArgs("encrypted", tinyDir.StorePath, 64, KeyBase64));
        await tinyService.Store.WaitAsync(CancellationToken.None);
        var tinyConnId = Guid.NewGuid().ToString();
        var tinyConn = tinyService.IndexForChecks(tinyConnId, scope);
        for (var u = 0; u < 36; u++)
        {
            var dbName = $"ScopeDb_{u:D2}";
            var colName = u == 35 ? "NeedleScopeColumn" : $"Col_{u}";
            var unit = BuildSqlUnit(tinyService.Budget, tinyService.Pool, dbName, b =>
            {
                var t = AddObj(b, "table", "tables", "dbo", $"Tbl_{u}");
                AddChild(b, t, "column", "columns", colName);
            }, modules: 0);
            unit.Number = tinyService.Store.ReadNumber();
            tinyConn.Put(unit);
        }
        await tinyService.Store.Idle();
        for (var u = 0; u < 36; u++)
            if (tinyConn.Get($"ScopeDb_{u:D2}") is { } du) tinyConn.Evict(du, IndexLedgerTier.Children);

        var tinyHot = tinyService.Search(new ObjectSearchArgs(tinyConnId, Guid.NewGuid().ToString(), "NeedleScopeColumn", In: "names", Kinds: ["column"], Surface: "tab:tiny-scope"), CancellationToken.None);
        var (tinyCold, _, _, tinyPartial) = await DrainColdAsync(tinyService, tinyConnId, tinyHot.Cold!.SearchId);
        check(!tinyPartial && tinyCold.Count == 1 && tinyCold[0].Object is { Database: "ScopeDb_35", Name: "NeedleScopeColumn" },
            $"T-5: scope-wide ChildNames scan resumes cleanly when slice byte budget expires mid-batch (count={tinyCold.Count}, partial={tinyPartial})");
    }

    // ---- 7. Lifecycle: 4-per-connection cap, close, idle timer between calls, Clear/disconnect ----

    private static async Task LifecycleCapIdleCloseAndClearAsync(Action<bool, string> check)
    {
        using var dir = new TempFolder("t5-life");
        var shortLimits = new ObjectIndexLimits { ColdIdleTimeout = TimeSpan.FromMilliseconds(200) };
        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost(), shortLimits);
        service.EvictionEnabled = true;
        service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
        await service.Store.WaitAsync(CancellationToken.None);

        var connId = Guid.NewGuid().ToString();
        var scope = IndexStoreScope.SqlServer("srv-life", "sa", ownDatabase: false)!;
        var conn = service.IndexForChecks(connId, scope);
        var db = BuildSqlUnit(service.Budget, service.Pool, "LifeDb", b =>
        {
            AddObj(b, "procedure", "storedProcedures", "dbo", "LifeProc", "CREATE PROC dbo.LifeProc AS SELECT 'LifeNeedle';");
        }, modules: 1);
        db.Number = service.Store.ReadNumber();
        conn.Put(db);
        await service.Store.Idle();
        conn.Evict(db, IndexLedgerTier.Definitions);

        // Max 4 live searches per connection: opening a 5th closes the 1st (oldest)!
        var ids = new List<string>();
        for (var i = 1; i <= 5; i++)
        {
            var r = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "LifeNeedle", In: "definitions", Surface: $"tab:s{i}"), CancellationToken.None);
            ids.Add(r.Cold!.SearchId);
        }
        check(service.ColdSearches.ActiveCountFor(connId) == 4, $"T-5: backend caps live cold searches at 4 per connection (live={service.ColdSearches.ActiveCountFor(connId)})");
        var oldestMore = await service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, ids[0]), CancellationToken.None);
        check(oldestMore.Done && oldestMore.Hits.Count == 0, "T-5: opening a 5th live search closed the oldest one");

        // explorer.search.close cancels and releases a live search.
        var closeRes = service.SearchClose(new ObjectSearchCloseArgs(connId, ids[1]));
        var closeAgain = service.SearchClose(new ObjectSearchCloseArgs(connId, ids[1]));
        var afterClose = await service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, ids[1]), CancellationToken.None);
        check(closeRes.Closed && !closeAgain.Closed && afterClose.Done && service.ColdSearches.ActiveCountFor(connId) == 3,
            "T-5: explorer.search.close releases live search and makes subsequent more return done");

        // Idle timer expires between calls after ColdIdleTimeout (200 ms) — poll rather than fixed sleep.
        var idleWatch = System.Diagnostics.Stopwatch.StartNew();
        while (service.ColdSearches.ActiveCountFor(connId) > 0 && idleWatch.Elapsed < TimeSpan.FromSeconds(5))
            await Task.Delay(15);
        check(service.ColdSearches.ActiveCountFor(connId) == 0, $"T-5: idle timer expires live cold searches between calls (live={service.ColdSearches.ActiveCountFor(connId)})");

        // Idle timer is stopped DURING explorer.search.more (even while waiting on busy global scan slots longer than ColdIdleTimeout).
        var queuedHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "LifeNeedle", In: "definitions", Surface: "tab:queued"), CancellationToken.None);
        var slot1 = await service.ColdSearches.Pool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
        var slot2 = await service.ColdSearches.Pool.AcquireAsync(TimeSpan.FromSeconds(5), CancellationToken.None);
        var queuedTask = service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, queuedHot.Cold!.SearchId), CancellationToken.None);
        SpinWait.SpinUntil(() => service.ColdSearches.Pool.WaitingCount >= 1, 2_000);
        await Task.Delay(320); // Longer than ColdIdleTimeout (200 ms) while in-flight!
        slot1!.Dispose();
        slot2!.Dispose();
        var queuedBatch = await queuedTask;
        check(queuedBatch.Done && queuedBatch.Hits.Count == 1,
            $"T-5: idle timer does not fire during in-flight explorer.search.more waiting on global slots (done={queuedBatch.Done}, hits={queuedBatch.Hits.Count})");

        // Concurrent explorer.search.more + concurrent explorer.search.close never throws ObjectDisposedException.
        var raceHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "LifeNeedle", In: "definitions", Surface: "tab:race"), CancellationToken.None);
        var raceId = raceHot.Cold!.SearchId;
        var raceOk = true;
        try
        {
            var tA = service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, raceId), CancellationToken.None);
            var tB = service.SearchMoreAsync(new ObjectSearchMoreArgs(connId, raceId), CancellationToken.None);
            var tC = Task.Run(() => service.SearchClose(new ObjectSearchCloseArgs(connId, raceId)));
            await Task.WhenAll(tA, tB, tC);
        }
        catch (ObjectDisposedException) { raceOk = false; }
        check(raceOk, "T-5: concurrent SearchMoreAsync and SearchClose complete cleanly without ObjectDisposedException");

        // Duplicate searchId on a different surface cleans up the prior surface entry (no orphaned live session).
        var dupId = Guid.NewGuid().ToString();
        _ = service.Search(new ObjectSearchArgs(connId, dupId, "LifeNeedle", In: "definitions", Surface: "tab:dup1"), CancellationToken.None);
        _ = service.Search(new ObjectSearchArgs(connId, dupId, "LifeNeedle", In: "definitions", Surface: "tab:dup2"), CancellationToken.None);
        check(service.ColdSearches.ActiveCountFor(connId) == 1,
            $"T-5: duplicate searchId on another surface replaces prior session without orphan (live={service.ColdSearches.ActiveCountFor(connId)})");
        service.SearchClose(new ObjectSearchCloseArgs(connId, dupId));

        // Strict coldLimit cap: never emits more than query.Limit cold hits even with exact matches.
        var capDb = BuildSqlUnit(service.Budget, service.Pool, "CapDb", b =>
        {
            AddObj(b, "table", "tables", "dbo", "CapAlpha");
            AddObj(b, "table", "tables", "dbo", "CapBeta");
            AddObj(b, "table", "tables", "dbo", "Cap");
            AddObj(b, "table", "tables", "dbo", "CapGamma");
        }, modules: 0);
        capDb.Number = service.Store.ReadNumber();
        conn.Put(capDb);
        await service.Store.Idle();
        conn.Evict(capDb, IndexLedgerTier.Names);
        var capHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Cap", In: "names", Database: "CapDb", Limit: 2, Surface: "tab:cap"), CancellationToken.None);
        var (capCold, _, capTotal, _) = await DrainColdAsync(service, connId, capHot.Cold!.SearchId);
        check(capCold.Count == 2 && capTotal == 4,
            $"T-5: cold hit emission strictly obeys query.Limit while total counts every match (emitted={capCold.Count}, total={capTotal})");

        // Store Clear (invalidated) closes live cold scans.
        _ = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "LifeNeedle", In: "definitions", Surface: "tab:clear"), CancellationToken.None);
        check(service.ColdSearches.ActiveCountFor(connId) == 1, "T-5: live cold search registered before Clear");
        await service.Store.ClearAsync();
        await service.Store.Idle();
        check(service.ColdSearches.ActiveCountFor(connId) == 0, "T-5: Store Clear (invalidated) closes all live cold scans");

        // Disconnect (Forget) closes live cold scans.
        var db2 = BuildSqlUnit(service.Budget, service.Pool, "LifeDb2", b =>
        {
            AddObj(b, "procedure", "storedProcedures", "dbo", "LifeProc2", "CREATE PROC dbo.LifeProc2 AS SELECT 'LifeNeedle';");
        }, modules: 1);
        db2.Number = service.Store.ReadNumber();
        conn.Put(db2);
        await service.Store.Idle();
        conn.Evict(db2, IndexLedgerTier.Definitions);
        _ = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "LifeNeedle", In: "definitions", Surface: "tab:forget"), CancellationToken.None);
        check(service.ColdSearches.ActiveCountFor(connId) == 1, "T-5: live cold search registered before disconnect");
        service.Forget(connId);
        check(service.ColdSearches.ActiveCountFor(connId) == 0, "T-5: disconnect (Forget) closes all live cold scans for that connection");
    }

    // ---- 8. C3 / H17 / H18 / M12b / P9a regression checks ----

    private static async Task SsisAgentAndOversizedNamesColdChecksAsync(Action<bool, string> check)
    {
        // H18 + C3 unit checks on BuildLabel and BuildHit (agentJobStep & schemaless parent guard, ssis* refs).
        check(ColdSearchSession.BuildLabel("Step1", null, null, "Job1") == "Job1.Step1"
            && ColdSearchSession.BuildLabel("Step1", "Job1", null, null) == "Job1.Step1"
            && ColdSearchSession.BuildLabel("ApiSecret", "LoadSales.dtsx", "Finance", "BillingETL") == "Finance.BillingETL.LoadSales.dtsx.ApiSecret"
            && ColdSearchSession.BuildLabel("Orders", "dbo", null, null) == "dbo.Orders"
            && ColdSearchSession.BuildLabel("Col1", null, "dbo", "Orders") == "dbo.Orders.Col1",
            "H18: ColdSearchSession.BuildLabel matches IndexedObject.Label for agentJobStep (no leading dot) and ssisParameter (Folder.Project.Package.Param)");

        var schemalessChildHit = ColdSearchSession.BuildHit(false, null, IndexFileUnit.Shape("agentJobStep", "agentJobs", "TSQL"),
            "Step1", null, "agentJob", null, "Job1", "agentJobs", "Job1.Step1", [5, 5], null, null, null, false, null, null, null, false);
        check(schemalessChildHit.Object.Parent is null,
            "C3: BuildHit never passes null into non-nullable ParentRefDto.Schema when a parent has no schema");

        // End-to-end cold vs hot SSIS parity (C3, H17, H18) across all 6 SSIS kinds + duplicate names across folders/projects.
        using (var dir = new TempFolder("t5-ssis"))
        {
            using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            service.EvictionEnabled = true;
            service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
            await service.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString();
            var scope = IndexStoreScope.SqlServer("srv-ssis", "sa", ownDatabase: false)!;
            var conn = service.IndexForChecks(connId, scope);

            var ssisUnit = BuildSqlUnit(service.Budget, service.Pool, "SSISDB", b =>
            {
                AddObj(b, "ssisFolder", "", null, "AlphaFolder", "Alpha folder desc");
                var projA = AddObj(b, "ssisProject", "ssisProjects", "AlphaFolder", "SharedProj", "Alpha project desc");
                var pkgA = AddObj(b, "ssisPackage", "ssisPackages", null, "SharedPkg.dtsx", "Shared package Alpha");
                b.Attach(pkgA, projA, false);
                var paramA = AddObj(b, "ssisParameter", "ssisProjects", "SharedPkg.dtsx", "SharedParam", "Alpha param def");
                b.Attach(paramA, projA, false);
                var envA = AddObj(b, "ssisEnvironment", "ssisEnvironments", "AlphaFolder", "SharedEnv", "Alpha env desc");
                var varA = AddObj(b, "ssisEnvironmentVariable", "ssisEnvironments", null, "SharedVar", "Alpha var def");
                b.Attach(varA, envA, false);

                AddObj(b, "ssisFolder", "", null, "BetaFolder", "Beta folder desc");
                var projB = AddObj(b, "ssisProject", "ssisProjects", "BetaFolder", "SharedProj", "Beta project desc");
                var pkgB = AddObj(b, "ssisPackage", "ssisPackages", null, "SharedPkg.dtsx", "Shared package Beta");
                b.Attach(pkgB, projB, false);
                var paramB = AddObj(b, "ssisParameter", "ssisProjects", "SharedPkg.dtsx", "SharedParam", "Beta param def");
                b.Attach(paramB, projB, false);
                var envB = AddObj(b, "ssisEnvironment", "ssisEnvironments", "BetaFolder", "SharedEnv", "Beta env desc");
                var varB = AddObj(b, "ssisEnvironmentVariable", "ssisEnvironments", null, "SharedVar", "Beta var def");
                b.Attach(varB, envB, false);
            }, modules: 12);
            ssisUnit.Number = service.Store.ReadNumber();
            conn.PutSsis(ssisUnit);
            await service.Store.Idle();

            // Capture hot hits before eviction for exact comparison.
            var hotAll = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Shared", In: "names", Surface: "tab:hot-ssis"), CancellationToken.None).Hits;
            var hotDotted = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "AlphaFolder.SharedProj.SharedPkg.dtsx.SharedParam", In: "names", Surface: "tab:hot-ssis-dot"), CancellationToken.None).Hits;

            // Evict SSIS unit to stub-only (both Names and Definitions cold on disk).
            conn.Evict(ssisUnit, IndexLedgerTier.Definitions);
            conn.Evict(ssisUnit, IndexLedgerTier.Names);
            check(ssisUnit.StubOnly, "C3: SSIS unit evicted to stub-only");

            // Cold name search for "Shared": must return BOTH AlphaFolder and BetaFolder objects (H17) with exact SSIS refs (C3).
            var coldSharedStart = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Shared", In: "names", Surface: "tab:cold-ssis"), CancellationToken.None);
            var (coldShared, _, _, coldSharedPartial) = await DrainColdAsync(service, connId, coldSharedStart.Cold!.SearchId);
            check(!coldSharedPartial && coldShared.Count == 10 && hotAll.Count == 10,
                $"H17: cold and hot search both return all 10 same-named SSIS objects across folders/projects without deduplicating (hot={hotAll.Count}, cold={coldShared.Count}, partial={coldSharedPartial})");

            var hotKeys = hotAll.Select(IndexSearch.HitIdentityKey).Order(StringComparer.Ordinal).ToList();
            var coldKeys = coldShared.Select(IndexSearch.HitIdentityKey).Order(StringComparer.Ordinal).ToList();
            check(hotKeys.Distinct(StringComparer.Ordinal).Count() == 10 && hotKeys.SequenceEqual(coldKeys),
                "C3+H17: every cold SSIS hit matches its hot ObjectRefDto identity key and SsisFolder/SsisProject fields");

            var coldParam = coldShared.FirstOrDefault(h => h.Object is { Kind: "ssisParameter", SsisFolder: "AlphaFolder", SsisProject: "SharedProj", Schema: "SharedPkg.dtsx", Name: "SharedParam", Database: null, Parent: null });
            var coldPkg = coldShared.FirstOrDefault(h => h.Object is { Kind: "ssisPackage", SsisFolder: "BetaFolder", SsisProject: "SharedProj", Name: "SharedPkg.dtsx", Database: null, Parent: null });
            var coldEnvVar = coldShared.FirstOrDefault(h => h.Object is { Kind: "ssisEnvironmentVariable", SsisFolder: "BetaFolder", Schema: "SharedEnv", Name: "SharedVar", Database: null, Parent: null });
            check(coldParam is { Label: "AlphaFolder.SharedProj.SharedPkg.dtsx.SharedParam" } && coldPkg is not null && coldEnvVar is not null,
                $"C3+H18: cold SSIS hits populate SsisFolder/SsisProject with null Database/Parent and full Folder.Project.Package.Param label (paramLabel={coldParam?.Label})");

            // Cold dotted & regex search on Folder.Project.Package.Param finds cold ssisParameter!
            var coldDottedStart = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "AlphaFolder.SharedProj.SharedPkg.dtsx.SharedParam", In: "names", Surface: "tab:cold-ssis-dot"), CancellationToken.None);
            var (coldDotted, _, _, coldDotPartial) = await DrainColdAsync(service, connId, coldDottedStart.Cold!.SearchId);
            var coldRegexStart = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), @"BetaFolder\.SharedProj\.SharedPkg\.dtsx\.SharedParam", Regex: true, In: "names", Surface: "tab:cold-ssis-rx"), CancellationToken.None);
            var (coldRegex, _, _, coldRxPartial) = await DrainColdAsync(service, connId, coldRegexStart.Cold!.SearchId);
            check(!coldDotPartial && coldDotted.Count == 1 && hotDotted.Count == 1 && coldDotted[0].Object == hotDotted[0].Object
                && !coldRxPartial && coldRegex.Count == 1 && coldRegex[0].Object is { Kind: "ssisParameter", SsisFolder: "BetaFolder", SsisProject: "SharedProj", Schema: "SharedPkg.dtsx", Name: "SharedParam" },
                $"H18: cold dotted and regex SSIS searches find package parameters under Folder.Project.Package.Param (dot={coldDotted.Count}, rx={coldRegex.Count})");

            // Cold definitions search on stub-only SSIS unit also emits exact SSIS refs (C3).
            var coldDefStart = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "Beta param def", In: "definitions", Surface: "tab:cold-ssis-def"), CancellationToken.None);
            var (coldDef, _, _, coldDefPartial) = await DrainColdAsync(service, connId, coldDefStart.Cold!.SearchId);
            check(!coldDefPartial && coldDef.Count == 1
                && coldDef[0].Object is { Kind: "ssisParameter", SsisFolder: "BetaFolder", SsisProject: "SharedProj", Schema: "SharedPkg.dtsx", Name: "SharedParam", Database: null, Parent: null }
                && coldDef[0].Label == "BetaFolder.SharedProj.SharedPkg.dtsx.SharedParam",
                $"C3: cold SSIS definition hit preserves SsisFolder/SsisProject and full label (count={coldDef.Count}, label={coldDef.FirstOrDefault()?.Label})");
        }

        // M12b: Stub-only unit whose raw Names section exceeds InSlotNamesFullCapacity (> 7.5 MiB) streams via StubNamesScanFilter + StubNamesStreamer
        // without marking partial or pooling into StringPool.
        using (var dir = new TempFolder("t5-large-names"))
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 256L * 1024 * 1024 };
            using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost(), limits);
            service.EvictionEnabled = true;
            service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 128, KeyBase64));
            await service.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString();
            var scope = IndexStoreScope.SqlServer("srv-large-names", "sa", ownDatabase: false)!;
            var conn = service.IndexForChecks(connId, scope);

            // ~85,000 distinct 76-char names + 23 bytes/entry overhead -> ~8.9 MiB raw Names (> 7.5 MiB InSlotNamesFullCapacity).
            var suffix = new string('x', 60);
            var hugeUnit = BuildSqlUnit(service.Budget, service.Pool, "HugeNamesDb", b =>
            {
                for (var i = 0; i < 85_000; i++)
                    AddObj(b, "table", "tables", "dbo", $"Tbl_{i:D6}_{suffix}");
                var parent = AddObj(b, "table", "tables", "sales", "OversizedNeedleParent");
                AddChild(b, parent, "trigger", "triggers", "tr_OversizedNeedleChild");
            }, modules: 0);
            hugeUnit.Number = service.Store.ReadNumber();
            conn.Put(hugeUnit);
            await service.Store.Idle();
            conn.Evict(hugeUnit, IndexLedgerTier.Names);
            check(hugeUnit.StubOnly, "M12b: > 7.5 MiB Names unit evicted to stub-only");

            // 1. Selective cold Names search (exercises Pass 0 pre-filter -> Pass 1 owners -> StubNamesStreamer).
            var selHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "OversizedNeedle", In: "names", Database: "HugeNamesDb", Surface: "tab:huge-1"), CancellationToken.None);
            var (selCold, _, selTotal, selPartial) = await DrainColdAsync(service, connId, selHot.Cold!.SearchId);
            check(!selPartial && selTotal == 2
                && selCold.Any(h => h.Object is { Kind: "table", Schema: "sales", Name: "OversizedNeedleParent" })
                && selCold.Any(h => h.Object is { Kind: "trigger", Name: "tr_OversizedNeedleChild", Parent: { Kind: "table", Schema: "sales", Name: "OversizedNeedleParent" } })
                && hugeUnit.StubOnly,
                $"M12b: > 7.5 MiB stub-only Names unit streams cleanly without partial or pooling (hits={selCold.Count}, total={selTotal}, partial={selPartial})");

            // 2. Selective miss (exercises Pass 0 zero-match early exit without Pass 1 or StubNamesStreamer).
            var missHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "NoSuchHugeNeedleZZ99", In: "names", Database: "HugeNamesDb", Surface: "tab:huge-2"), CancellationToken.None);
            var (missCold, _, missTotal, missPartial) = await DrainColdAsync(service, connId, missHot.Cold!.SearchId);
            check(!missPartial && missCold.Count == 0 && missTotal == 0 && hugeUnit.StubOnly,
                $"M12b: > 7.5 MiB stub-only Names miss completes without partial (hits={missCold.Count}, partial={missPartial})");

            // 3. Kind-filtered + pre-filter-bypassed search (short query "tr" targeting triggers only -> exercises !usePreFilter path).
            var kindHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "tr", In: "names", Kinds: ["trigger"], Database: "HugeNamesDb", Surface: "tab:huge-3"), CancellationToken.None);
            var (kindCold, _, kindTotal, kindPartial) = await DrainColdAsync(service, connId, kindHot.Cold!.SearchId);
            check(!kindPartial && kindTotal == 1 && kindCold.Count == 1 && kindCold[0].Object.Name == "tr_OversizedNeedleChild" && hugeUnit.StubOnly,
                $"M12b: > 7.5 MiB stub-only Names pre-filter-bypassed kind-filtered search succeeds without partial (hits={kindCold.Count}, partial={kindPartial})");
        }

        // M12b (block-boundary split): StubNamesScanFilter keeps reading shapes and SectionCounts/keptShapes across block boundaries,
        // and rejects mismatched shapeCount on Pass 1.
        {
            var budget = new IndexBudget(16 * 1024 * 1024);
            var pool = new StringPool(budget);
            var splitUnit = BuildSqlUnit(budget, pool, "SplitShapesDb", b =>
            {
                AddObj(b, "table", "tables", "dbo", "v_TableNeedle");
                AddObj(b, "view", "views", "dbo", "v_ViewNeedle");
                AddObj(b, "procedure", "storedProcedures", "dbo", "v_ProcNeedle");
            }, modules: 0);
            var rawNames = EncodeRawNames(IndexUnit.Of(splitUnit, IndexUnitKind.Database), out var splitSummary);

            // Feed rawNames in 11-byte blocks (splits mid-Shapes, before SectionCounts, mid-SectionCounts, mid-entries).
            static bool FeedChunked(StubNamesScanFilter filter, byte[] data, int chunkSize)
            {
                for (var off = 0; off < data.Length && !filter.Finished; off += chunkSize)
                {
                    var len = Math.Min(chunkSize, data.Length - off);
                    if (!filter.FeedBlock(data.AsSpan(off, len), off + len >= data.Length)) return false;
                }
                return true;
            }

            // (a) Pre-filter ON (Pass 0 + Pass 1) with kind filter ["view"] across 11-byte chunks:
            var viewOnly = new HashSet<string>(StringComparer.Ordinal) { "view" };
            var qPre = new SearchQuery("Needle", CaseSensitive: false, WholeWord: false, Regex: false, Names: true, Definitions: false, Kinds: viewOnly, Database: null, Limit: 100);
            var (pfPre, _) = ColdSearchPreFilter.Create(qPre);
            var fPre = new StubNamesScanFilter(splitSummary, pfPre, dbNameMatchesPreFilter: false, qPre, hotScannedEntries: 0);
            var pass0Ok = FeedChunked(fPre, rawNames, 11) && !fPre.Finished;
            var pass1Ok = FeedChunked(fPre, rawNames, 11) && fPre.Finished;
            var preBatch = new List<int>();
            var preCur = 0;
            fPre.CollectNextBatch(ref preCur, preBatch, 16);
            check(pfPre.Active && pass0Ok && pass1Ok
                && fPre.Shapes.Length == 3 && fPre.Shapes.All(s => s.Kind is not null && s.Folder is not null)
                && preBatch.Count == 1 && preBatch[0] == 1,
                $"M12b: StubNamesScanFilter handles Shapes/SectionCounts split across blocks with pre-filter ON (p0={pass0Ok}, p1={pass1Ok}, shapes={fPre.Shapes.Length}, cands={preBatch.Count})");

            // (b) Pre-filter OFF (short query "v_") with kind filter ["view"] across 11-byte chunks:
            var qNoPre = new SearchQuery("v_", CaseSensitive: false, WholeWord: false, Regex: false, Names: true, Definitions: false, Kinds: viewOnly, Database: null, Limit: 100);
            var (pfNoPre, _) = ColdSearchPreFilter.Create(qNoPre);
            var fNoPre = new StubNamesScanFilter(splitSummary, pfNoPre, dbNameMatchesPreFilter: false, qNoPre, hotScannedEntries: 0);
            var noPreOk = FeedChunked(fNoPre, rawNames, 11) && fNoPre.Finished;
            var noPreBatch = new List<int>();
            var noPreCur = 0;
            fNoPre.CollectNextBatch(ref noPreCur, noPreBatch, 16);
            check(!pfNoPre.Active && noPreOk
                && fNoPre.Shapes.Length == 3 && fNoPre.Shapes.All(s => s.Kind is not null && s.Folder is not null)
                && noPreBatch.Count == 1 && noPreBatch[0] == 1,
                $"M12b: StubNamesScanFilter preserves keptShapes across block splits with pre-filter OFF (ok={noPreOk}, shapes={fNoPre.Shapes.Length}, cands={noPreBatch.Count})");

            // (c) Pass 1 rejects tampered shapeCount != shapes.Length:
            var fTamper = new StubNamesScanFilter(splitSummary, pfPre, dbNameMatchesPreFilter: false, qPre, hotScannedEntries: 0);
            var tPass0 = FeedChunked(fTamper, rawNames, 11) && !fTamper.Finished;
            var tampered = (byte[])rawNames.Clone();
            // Header layout for Database: u16 unitFlags(2) + text("SplitShapesDb": 1+4+13=18) + headerCounts(12) -> shapeCount at offset 32.
            var shapeCountOffset = 2 + 1 + 4 + Encoding.UTF8.GetByteCount("SplitShapesDb") + 12;
            BinaryPrimitives.WriteInt32LittleEndian(tampered.AsSpan(shapeCountOffset, 4), 2);
            var tPass1Rejected = !FeedChunked(fTamper, tampered, 11);
            check(tPass0 && tPass1Rejected,
                $"M12b: StubNamesScanFilter rejects mismatched shapeCount on Pass 1 (p0={tPass0}, rejected={tPass1Rejected})");
        }

        // P9a: Streaming SqliteBlob read safely rejects non-blob, zero-length, oversized, and length-mismatched blocks without throwing.
        using (var dir = new TempFolder("t5-blob-damage"))
        {
            using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            service.EvictionEnabled = true;
            service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
            await service.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString();
            var scope = IndexStoreScope.SqlServer("srv-blob-dmg", "sa", ownDatabase: false)!;
            var conn = service.IndexForChecks(connId, scope);
            var dmgTextUnit = BuildSqlUnit(service.Budget, service.Pool, "DmgTextDb", b =>
                AddObj(b, "procedure", "storedProcedures", "dbo", "DmgTextProc", "CREATE PROC dbo.DmgTextProc AS SELECT 'DmgTextNeedle';"), modules: 1);
            var dmgZeroUnit = BuildSqlUnit(service.Budget, service.Pool, "DmgZeroDb", b =>
                AddObj(b, "procedure", "storedProcedures", "dbo", "DmgZeroProc", "CREATE PROC dbo.DmgZeroProc AS SELECT 'DmgZeroNeedle';"), modules: 1);
            var dmgOverUnit = BuildSqlUnit(service.Budget, service.Pool, "DmgOverDb", b =>
                AddObj(b, "procedure", "storedProcedures", "dbo", "DmgOverProc", "CREATE PROC dbo.DmgOverProc AS SELECT 'DmgOverNeedle';"), modules: 1);
            var validBlobUnit = BuildSqlUnit(service.Budget, service.Pool, "ValidBlobDb", b =>
                AddObj(b, "procedure", "storedProcedures", "dbo", "ValidBlobProc", "CREATE PROC dbo.ValidBlobProc AS SELECT 'ValidBlobNeedle';"), modules: 1);
            foreach (var u in new[] { dmgTextUnit, dmgZeroUnit, dmgOverUnit, validBlobUnit })
            {
                u.Number = service.Store.ReadNumber();
                conn.Put(u);
                await service.Store.Idle();
            }
            foreach (var u in new[] { dmgTextUnit, dmgZeroUnit, dmgOverUnit, validBlobUnit })
                conn.Evict(u, IndexLedgerTier.Definitions);

            // Corrupt 3 separate units directly in SQLite (non-blob TEXT, ZEROBLOB(0), ZEROBLOB(> MostSealedBlock)) and exercise IndexDbSlice.ReadBlob directly on the 4th.
            var dbFile = Directory.GetFiles(dir.StorePath, "index-*.db").Single();
            await service.Store.WaitAsync(CancellationToken.None);
            long validRowId = -1;
            int validLen = -1;
            using (var rawConn = new Microsoft.Data.Sqlite.SqliteConnection($"Data Source={dbFile};Pooling=False"))
            {
                rawConn.Open();
                var unitRows = new List<(long RowId, int Len)>();
                using (var q = rawConn.CreateCommand())
                {
                    q.CommandText = "SELECT rowid, octet_length(block) FROM parts WHERE section = @sec ORDER BY rowid";
                    q.Parameters.AddWithValue("@sec", (long)IndexSection.Definitions);
                    using var r = q.ExecuteReader();
                    while (r.Read()) unitRows.Add((r.GetInt64(0), (int)r.GetInt64(1)));
                }
                check(unitRows.Count == 4, $"P9a setup: found 4 Definitions part rows (got {unitRows.Count})");

                // Direct IndexDbSlice.ReadBlob boundary checks on the valid row before any corruption:
                validRowId = unitRows[3].RowId;
                validLen = unitRows[3].Len;
                var slice = new IndexDb.IndexDbSlice(rawConn, 0);
                var buf = new byte[validLen + 16];
                var okRead = slice.ReadBlob("parts", "block", validRowId, validLen, buf);
                var zeroExpected = slice.ReadBlob("parts", "block", validRowId, 0, buf);
                var negExpected = slice.ReadBlob("parts", "block", validRowId, -1, buf);
                var smallDest = slice.ReadBlob("parts", "block", validRowId, validLen, buf.AsSpan(0, Math.Max(0, validLen - 1)));
                var wrongShort = slice.ReadBlob("parts", "block", validRowId, validLen - 1, buf);
                var wrongLong = slice.ReadBlob("parts", "block", validRowId, validLen + 1, buf);
                var missingRow = slice.ReadBlob("parts", "block", 999_999_999L, validLen, buf);
                check(okRead == validLen && zeroExpected == -1 && negExpected == -1 && smallDest == -1 && wrongShort == -1 && wrongLong == -1 && missingRow == -1,
                    $"P9a: IndexDbSlice.ReadBlob reads exact length and returns -1 on invalid expectedLength/destination/rowid (ok={okRead}/{validLen})");

                using (var cmd = rawConn.CreateCommand())
                {
                    cmd.CommandText = "UPDATE parts SET block = 'not-a-blob' WHERE rowid = @r";
                    cmd.Parameters.AddWithValue("@r", unitRows[0].RowId);
                    cmd.ExecuteNonQuery();
                }
                using (var cmd = rawConn.CreateCommand())
                {
                    cmd.CommandText = "UPDATE parts SET block = ZEROBLOB(0) WHERE rowid = @r";
                    cmd.Parameters.AddWithValue("@r", unitRows[1].RowId);
                    cmd.ExecuteNonQuery();
                }
                using (var cmd = rawConn.CreateCommand())
                {
                    cmd.CommandText = $"UPDATE parts SET block = ZEROBLOB({IndexStore.MostSealedBlock + 8}) WHERE rowid = @r";
                    cmd.Parameters.AddWithValue("@r", unitRows[2].RowId);
                    cmd.ExecuteNonQuery();
                }
            }

            var textHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "DmgTextNeedle", In: "definitions", Database: "DmgTextDb", Surface: "tab:dmg-text"), CancellationToken.None);
            var (textCold, _, _, textPartial) = await DrainColdAsync(service, connId, textHot.Cold!.SearchId);
            var zeroHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "DmgZeroNeedle", In: "definitions", Database: "DmgZeroDb", Surface: "tab:dmg-zero"), CancellationToken.None);
            var (zeroCold, _, _, zeroPartial) = await DrainColdAsync(service, connId, zeroHot.Cold!.SearchId);
            var overHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "DmgOverNeedle", In: "definitions", Database: "DmgOverDb", Surface: "tab:dmg-over"), CancellationToken.None);
            var (overCold, _, _, overPartial) = await DrainColdAsync(service, connId, overHot.Cold!.SearchId);
            var validHot = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), "ValidBlobNeedle", In: "definitions", Database: "ValidBlobDb", Surface: "tab:dmg-ok"), CancellationToken.None);
            var (validCold, _, _, validPartial) = await DrainColdAsync(service, connId, validHot.Cold!.SearchId);
            check(textPartial && textCold.Count == 0
                && zeroPartial && zeroCold.Count == 0
                && overPartial && overCold.Count == 0
                && !validPartial && validCold.Count == 1,
                $"P9a: ReadBlobIntoScratch rejects TEXT, ZEROBLOB(0), and oversized blobs as partial without throwing while valid unit succeeds (text={textPartial}, zero={zeroPartial}, over={overPartial}, valid={validCold.Count})");
        }
    }

    private static byte[] EncodeRawNames(IndexUnit unit, out IndexUnitSummary summary)
    {
        var plan = IndexUnitCodec.Prepare(unit, listingBytes: 0);
        var sink = new RawNamesCollector();
        summary = IndexUnitCodec.Encode(unit, plan, ReadOnlySpan<byte>.Empty, sink, CancellationToken.None);
        return sink.ToArray();
    }

    private sealed class RawNamesCollector : IIndexBlockSink
    {
        private readonly MemoryStream raw = new();
        private readonly byte[] scratch = new byte[IndexUnitCodec.NamesBlockBytes + 1024];

        public void Block(IndexSection section, int number, ReadOnlySpan<byte> payload)
        {
            if (section != IndexSection.Names) return;
            if (!IndexUnitCodec.TryUnframeInto(payload, scratch, out var rawLen, out var inPlace))
                throw new InvalidOperationException("Failed to unframe Names block in test.");
            if (inPlace) raw.Write(payload.Slice(5, rawLen));
            else raw.Write(scratch, 0, rawLen);
        }

        public byte[] ToArray() => raw.ToArray();
    }

    // ---- 7b. Hot vs cold parity for IgnoreDeclaration (names-hot/defs-cold + stub-only) ----

    private static async Task DeclarationFilterColdParityAsync(Action<bool, string> check)
    {
        using var dir = new TempFolder("t5-decl-parity");
        using var service = new ObjectSearchService(new FreshnessChecks.ProfileHost());
        service.EvictionEnabled = true;
        service.Store.Configure(new IndexStoreConfigureArgs("encrypted", dir.StorePath, 64, KeyBase64));
        await service.Store.WaitAsync(CancellationToken.None);

        var connId = Guid.NewGuid().ToString();
        var scope = IndexStoreScope.SqlServer("srv-decl", "sa", ownDatabase: false)!;
        var conn = service.IndexForChecks(connId, scope);

        var pad = new string(' ', 600);
        var db = BuildSqlUnit(service.Budget, service.Pool, "SalesDb", b =>
        {
            var tbl = AddObj(b, "table", "tables", "vw", "SalesTable");
            AddChild(b, tbl, "constraint", "constraints", "CK_Sales", "([vw].[Sales] > 0)");
            AddObj(b, "view", "views", "vw", "Sales", $"CREATE VIEW [vw].[Sales]\nAS\nSELECT 1 AS Amount{pad};");
            AddObj(b, "procedure", "storedProcedures", "dbo", "usp_UseSales", "CREATE OR ALTER PROCEDURE dbo.usp_UseSales\nAS\nSELECT * FROM [vw].[Sales];");
            AddObj(b, "procedure", "storedProcedures", "dbo", "usp_SelfCall", "-- header [dbo].[usp_SelfCall]\nCREATE PROC [dbo].[usp_SelfCall]\nAS\nEXEC [dbo].[usp_SelfCall];");
            AddChild(b, tbl, "trigger", "tableTriggers", "trg_Sales", "CREATE TRIGGER [dbo].[trg_Sales]\nON [vw].[Sales]\nAFTER INSERT\nAS\nSELECT 1;");
        }, modules: 5);
        db.Number = service.Store.ReadNumber();
        conn.Put(db);
        await service.Store.Idle();

        async Task<string[]> CollectAsync(string text, string inScope, bool ignoreDeclaration, bool regex = false)
        {
            var res = service.Search(new ObjectSearchArgs(connId, Guid.NewGuid().ToString(), text, In: inScope, Regex: regex, Surface: "tab:decl", IgnoreDeclaration: ignoreDeclaration), CancellationToken.None);
            var hits = new List<ObjectSearchHit>(res.Hits);
            var patches = new List<ObjectSearchPatch>();
            if (res.Cold is not null)
            {
                var (coldHits, coldPatches, _, _) = await DrainColdAsync(service, connId, res.Cold.SearchId);
                hits.AddRange(coldHits);
                patches.AddRange(coldPatches);
            }
            var patchByKey = patches.ToDictionary(p => p.Key, p => p.Definition);
            return [.. hits.Select(h =>
            {
                var def = h.Definition ?? (h.PatchKey is not null && patchByKey.TryGetValue(h.PatchKey, out var patched) ? patched : null);
                return $"{IndexSearch.HitIdentityKey(h)}|def={(def is null ? "none" : $"{def.Line}:{def.Matches}")}";
            }).Order(StringComparer.Ordinal)];
        }

        var cases = new (string Label, string Text, string Scope, bool Ignore, bool Regex)[]
        {
            ("defs [vw].[Sales] ignore=true", "[vw].[Sales]", "definitions", true, false),
            ("defs [vw].[Sales] ignore=false", "[vw].[Sales]", "definitions", false, false),
            ("defs usp_SelfCall ignore=true", "usp_SelfCall", "definitions", true, false),
            ("defs usp_SelfCall ignore=false", "usp_SelfCall", "definitions", false, false),
            ("defs trg_Sales ignore=true", "trg_Sales", "definitions", true, false),
            ("defs CREATE VIEW [vw].[Sales] ignore=true", "CREATE VIEW [vw].[Sales]", "definitions", true, false),
            ("defs crossing regex ignore=true", @"vw|Sales\]\nAS", "definitions", true, true),
            ("defs crossing regex ignore=false", @"vw|Sales\]\nAS", "definitions", false, true),
            ("all Sales ignore=true", "Sales", "all", true, false),
            ("all Sales ignore=false", "Sales", "all", false, false)
        };

        var hotResults = new Dictionary<string, string[]>();
        foreach (var c in cases)
            hotResults[c.Label] = await CollectAsync(c.Text, c.Scope, c.Ignore, c.Regex);

        // Sanity-check the hot baseline itself: [vw].[Sales] ignore=true excludes view Sales, keeps usp_UseSales, trg_Sales, CK_Sales,
        // and crossing regex 'vw|Sales\]\nAS' skips 'vw' inside [vw].[Sales] while keeping 'Sales]\nAS' (1 match on view Sales).
        check(hotResults["defs [vw].[Sales] ignore=true"].Length == 3
            && !hotResults["defs [vw].[Sales] ignore=true"].Any(r => r.Contains("view\u0000SalesDb\u0000vw\u0000Sales", StringComparison.Ordinal))
            && hotResults["defs [vw].[Sales] ignore=false"].Length == 4
            && hotResults["defs usp_SelfCall ignore=true"].Single().EndsWith("|def=1:2", StringComparison.Ordinal)
            && hotResults["defs usp_SelfCall ignore=false"].Single().EndsWith("|def=1:3", StringComparison.Ordinal)
            && hotResults["defs trg_Sales ignore=true"].Length == 0
            && hotResults["defs CREATE VIEW [vw].[Sales] ignore=true"].Length == 1
            && hotResults["defs crossing regex ignore=true"].Any(r => r.Contains("view\u0000SalesDb\u0000vw\u0000Sales", StringComparison.Ordinal) && r.EndsWith("|def=1:1", StringComparison.Ordinal))
            && hotResults["defs crossing regex ignore=false"].Any(r => r.Contains("view\u0000SalesDb\u0000vw\u0000Sales", StringComparison.Ordinal) && r.EndsWith("|def=1:2", StringComparison.Ordinal)),
            "T-5: hot baseline matches expected IgnoreDeclaration results");

        // Evict Definitions + Children (Names hot), then Names (stub-only) and assert exact parity!
        conn.Evict(db, IndexLedgerTier.Definitions);
        conn.Evict(db, IndexLedgerTier.Children);
        foreach (var c in cases)
        {
            var coldDefs = await CollectAsync(c.Text, c.Scope, c.Ignore, c.Regex);
            check(coldDefs.SequenceEqual(hotResults[c.Label]),
                $"T-5: IgnoreDeclaration cold-defs parity ({c.Label}): got=[{string.Join(", ", coldDefs)}] expected=[{string.Join(", ", hotResults[c.Label])}]");
        }

        conn.Evict(db, IndexLedgerTier.Names);
        foreach (var c in cases)
        {
            var stubOnly = await CollectAsync(c.Text, c.Scope, c.Ignore, c.Regex);
            check(stubOnly.SequenceEqual(hotResults[c.Label]),
                $"T-5: IgnoreDeclaration stub-only parity ({c.Label}): got=[{string.Join(", ", stubOnly)}] expected=[{string.Join(", ", hotResults[c.Label])}]");
        }
    }

    // ---- Helpers ----

    private static async Task<(List<ObjectSearchHit> Hits, List<ObjectSearchPatch> Patches, int TotalAdded, bool Partial)> DrainColdAsync(
        ObjectSearchService service, string connectionId, string searchId, Action<ObjectSearchMoreResult>? onDone = null)
    {
        var hits = new List<ObjectSearchHit>();
        var patches = new List<ObjectSearchPatch>();
        var total = 0;
        var partial = false;
        for (var i = 0; i < 200; i++)
        {
            var batch = await service.SearchMoreAsync(new ObjectSearchMoreArgs(connectionId, searchId), CancellationToken.None);
            hits.AddRange(batch.Hits);
            patches.AddRange(batch.Patches);
            total += batch.TotalAdded;
            partial |= batch.Partial;
            if (batch.Done)
            {
                onDone?.Invoke(batch);
                return (hits, patches, total, partial);
            }
        }
        throw new InvalidOperationException("Cold search did not complete within 200 batches.");
    }

    private static int AddObj(ObjectTable.Builder b, string kind, string folder, string? schema, string name, string? definition = null)
    {
        if (schema is not null) b.Text(schema);
        b.Text(name);
        var at = b.Add(kind, folder, null, schema, name, DateTime.UtcNow, false);
        if (definition is not null)
        {
            var held = DefinitionText.Hold(definition);
            b.Text(held);
            b.SetDefinition(at, held, cut: false);
        }
        return at;
    }

    private static int AddChild(ObjectTable.Builder b, int parent, string kind, string folder, string name, string? definition = null)
    {
        b.Text(name);
        var at = b.Add(kind, folder, null, null, name, null, false);
        b.Attach(at, parent, false);
        if (definition is not null)
        {
            var held = DefinitionText.Hold(definition);
            b.Text(held);
            b.SetDefinition(at, held, cut: false);
        }
        return at;
    }

    private static DatabaseIndex BuildSqlUnit(IndexBudget budget, StringPool pool, string database, Action<ObjectTable.Builder> populate, int modules)
    {
        var b = new ObjectTable.Builder();
        populate(b);
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        budget.Force(names + children + definitions);
        return new DatabaseIndex(database, pooled, names + children + definitions, modules: modules, cut: 0, pooled: true);
    }

    private sealed class TempFolder : IDisposable
    {
        public string Root { get; }
        public string StorePath { get; }
        public TempFolder(string prefix)
        {
            Root = Directory.CreateTempSubdirectory($"varia-{prefix}-").FullName;
            StorePath = Path.Combine(Root, IndexStoreLimits.FolderName);
            Directory.CreateDirectory(StorePath);
        }
        public void Dispose()
        {
            Microsoft.Data.Sqlite.SqliteConnection.ClearAllPools();
            try { Directory.Delete(Root, recursive: true); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }
    }
}
