using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using Google.Apis.Bigquery.v2.Data;
using Microsoft.Data.SqlClient;
using Microsoft.Data.Sqlite;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Tiered reload offline checks (docs/search-index.md, Startup):
/// <list type="number">
/// <item>SQL Server startup reload loads Names only (leaving Children, Definitions, and Listing cold), then cold search
/// (T-5) and on-demand editor lookup/part load (T-3c) serve cold parts cleanly;</item>
/// <item>SQL Server over-cap startup reads headers first, prioritizes active/tab databases then recency (<c>UsedAt</c> desc),
/// leaves the tail stub-only without opening/decrypting their blocks, and cold search + lookup still work on stubs;</item>
/// <item>BigQuery startup reload loads Names only (leaving Children and Definitions cold) and Pass 1 decides unchanged
/// without loading cold parts;</item>
/// <item>BigQuery over-cap startup reads headers first, orders billing -&gt; starred -&gt; discovered then recency (<c>UsedAt</c> desc),
/// loads Names for the fitting prefix only, leaves the tail stub-only without a reload cliff, and Pass 1 decides unchanged from stubs;</item>
/// <item>Generation replacement mid-two-step startup (both SQL Server and BigQuery) re-reads the <c>units</c> row, loads the
/// new generation when it fits remaining cap, and downgrades to stub when it exceeds remaining cap;</item>
/// <item>BigQuery Pass 2 shares the build allowance via <see cref="IndexBuildCoordinator"/> (concurrent sharing/outgrowing to
/// read-alone, zero hold-and-wait on <see cref="IndexAdmissionQueue"/> when warming a cold dataset before Pass 2, and never
/// violating interactive reserve / cold-scan scratch);</item>
/// <item>SQL Server left-out definitions re-read under the admission rule (re-reads when evictable room + credit exceeds
/// <c>NeededBytes</c> or baseline even when <c>budget.Free &lt; NamesReserveBytes</c>, stays kept when room is unevictable,
/// and applies equally to saved DB reload, freshness check, and <see cref="ResourceCatalog"/> resource sets).</item>
/// </list>
/// </summary>
internal static class IndexReloadTierChecks
{
    public const string Argument = "--index-reload-tier-checks";
    private static readonly byte[] Key = [.. Enumerable.Range(0, 32).Select(at => (byte)(at * 13 + 7))];
    private const string Billing = BigQueryReloadChecks.Billing;

    public static async Task RunAsync(Action<bool, string> check)
    {
        await SqlTieredConnectAndColdUseAsync(check);
        await SqlSharedLoginColdRefreshAsync(check);
        await SqlOverCapPriorityAndStubsAsync(check);
        await BigQueryTieredConnectAndPass1Async(check);
        await BigQueryOverCapOrderAndNoCliffAsync(check);
        await GenerationReplacedMidTwoStepStartupAsync(check);
        await BigQueryPass2BuildAllowanceSharingAsync(check);
        await SqlLeftOutDefinitionsAdmissionRuleAsync(check);
        await ReviewRound1RegressionChecksAsync(check);
        await ReviewRound2RegressionChecksAsync(check);
    }

    private sealed class FakeSqlHost : IObjectSearchHost
    {
        private readonly ServerProfile profile = new(16, "16.0.1000", 3, "sa", false, true, false, ExplorerCatalog.MinBand, false, "localhost", false, "sid:01");
        public IReadOnlyList<string> Priority { get; set; } = [];
        public ServerProfile Profile(string connectionId) => profile;
        public SqlConnection Connection(string connectionId, string? database) => throw new NotSupportedException("Offline T-4 test host does not open SQL connections.");
        public Task OpenAsync(SqlConnection connection, CancellationToken token) => throw new NotSupportedException("Offline T-4 test host does not open SQL connections.");
        public Dictionary<string, string> HomeDatabases { get; } = [];
        public string? HomeDatabase(string connectionId) => HomeDatabases.GetValueOrDefault(connectionId, "master");
        public IReadOnlyList<string> PriorityDatabases(string connectionId) => Priority;
    }

    private static ObjectSearchService NewService(BigQueryReloadChecks.Folder folder, FakeSqlHost? host = null, ObjectIndexLimits? limits = null)
    {
        var service = new ObjectSearchService(host ?? new FakeSqlHost(), limits);
        service.Store.Configure(new("encrypted", folder.Path, IndexStoreLimits.DefaultDiskMiB, Convert.ToBase64String(Key)));
        return service;
    }

    private static (SqlSync Sync, SqlFingerprint Print) MakeSqlSync(int dbId, string marker, bool definitions = true, bool children = true)
    {
        var digest = SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("digest:" + dbId + ":" + marker))[..SqlSync.DigestBytes];
        var perms = SHA256.HashData(System.Text.Encoding.UTF8.GetBytes("perms:" + dbId))[..SqlSync.DigestBytes];
        var created = 638_000_000_000_000_000L + dbId * 1_000L;
        var broker = new Guid(dbId, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10);
        var sync = new SqlSync(definitions, children, dbId, created, broker, 1, digest, 0, perms);
        var print = new SqlFingerprint(dbId, created, broker, 1, 160, 0, digest, new SqlHashSum(1, 2, 3), perms);
        return (sync, print);
    }

    private static DatabaseIndex BuildRichSqlUnit(IndexBudget budget, StringPool pool, string database, string tag, int tables, int columnsPerTable,
        byte[] syncBytes, long number, int leftOut = 0, long neededBytes = 0, int defRepeat = 1, bool includeProc = true)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        var intTypeId = b.Text("int");
        var intType = b.Details.AddType(intTypeId, -1, 56, 56, false, false);
        var listingRows = new List<SqlListingRow>();
        for (var t = 0; t < tables; t++)
        {
            var tableName = $"tbl_{tag}_{t:D3}";
            b.Text(tableName);
            var tAt = b.Add("table", "Tables", null, "dbo", tableName, null, false);
            listingRows.Add(new(1000 + t, 0, 1000 + t, 1000 + t, tAt));
            for (var c = 0; c < columnsPerTable; c++)
            {
                var colName = $"col_{tag}_{t:D3}_{c:D2}";
                b.Text(colName);
                var cAt = b.Add("column", "Columns", null, null, colName, null, false);
                b.Attach(cAt, tAt, false);
                b.Details.SetTyped(cAt, intType, 4, 10, 0, (short)(c + 1), TypedFlags.None);
            }
        }
        if (includeProc)
        {
            var procName = $"usp_{tag}_main";
            b.Text(procName);
            var pAt = b.Add("procedure", "Procedures", null, "dbo", procName, null, false);
            listingRows.Add(new(9000, 0, 9000, 9000, pAt));
            var defText = DefinitionText.Hold(string.Concat(Enumerable.Repeat($"CREATE PROCEDURE dbo.usp_{tag}_main AS SELECT N'def_marker_{tag}'; ", defRepeat)));
            b.Text(defText);
            b.SetDefinition(pAt, defText, cut: false);
        }
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var listingBytes = SqlListing.ToBytes(listingRows) ?? [];
        var (namesStruct, childStruct, defStruct) = pooled.ComputeTierStructuralBytes(null, pooled: true);
        var structural = namesStruct + childStruct + defStruct + listingBytes.Length;
        budget.Force(structural);
        var unit = new DatabaseIndex(database, pooled, structural, modules: includeProc ? 1 : 0, cut: leftOut, pooled: true)
        {
            LeftOut = leftOut,
            Sync = syncBytes,
            Number = number,
            BuiltByNumber = number,
            Extra = listingBytes,
            ListingCharge = listingBytes.Length,
            NeededBytes = neededBytes
        };
        return unit;
    }

    private static async Task<List<string>> SearchWithColdAsync(ObjectSearchService service, string connectionId, string text, string surface,
        string? database = null, string? project = null, string? dataset = null, bool bigQuery = false)
    {
        var initial = service.Search(new(connectionId, Guid.NewGuid().ToString(), text, false, false, false, "all",
            Database: database, Project: project, Dataset: dataset, Surface: surface), CancellationToken.None, bigQuery: bigQuery);
        var hits = initial.Hits.Select(hit => hit.Object.Kind + ":" + hit.Label).ToList();
        var cold = initial.Cold;
        while (cold is { Done: false })
        {
            var more = await service.SearchMoreAsync(new(connectionId, cold.SearchId), CancellationToken.None, bigQuery: bigQuery);
            foreach (var hit in more.Hits) hits.Add(hit.Object.Kind + ":" + hit.Label);
            if (more.Done) break;
        }
        if (cold is not null) service.SearchClose(new(connectionId, cold.SearchId), bigQuery: bigQuery);
        return hits;
    }

    private static async Task<ObjectIndexResult> BuildBqAsync(ObjectSearchService service, BigQueryReloadChecks.Source source, string connectionId,
        List<string>? starred = null, bool allProjects = true)
    {
        var args = new ObjectIndexArgs(connectionId, Guid.NewGuid().ToString(),
            StarredProjects: starred, AllProjects: allProjects);
        return await service.IndexBigQueryAsync(args, source, CancellationToken.None);
    }

    private static async Task SqlSharedLoginColdRefreshAsync(Action<bool, string> check)
    {
        using var folder = new BigQueryReloadChecks.Folder();
        var host = new FakeSqlHost();
        using var service = NewService(folder, host);
        var writer = Guid.NewGuid().ToString();
        var reader = Guid.NewGuid().ToString();
        const string db = "SalesDb";
        host.HomeDatabases[writer] = db;
        var scope = service.ScopeOf(writer, host.Profile(writer))!;
        var index = service.IndexForChecks(writer, scope);
        // More than 32 databases also exercises the scope-wide header path without a database chip.
        var names = Enumerable.Range(1, 32).Select(i => $"Archive{i}").Append(db).ToList();
        var original = MakeSqlSync(10, "original");
        var changed = MakeSqlSync(10, "added");
        foreach (var name in names)
            index.Put(BuildRichSqlUnit(service.Budget, service.Pool, name, "original", 1, 1,
                original.Sync.ToBytes(), service.Store.ReadNumber()));
        await service.Store.Idle();

        var now = original.Print;
        service.SqlListDatabasesForChecks = (_, _) => Task.FromResult(names.ToList());
        service.SqlFingerprintForChecks = (name, _) => Task.FromResult<SqlFingerprint?>(name == db ? now : original.Print);
        service.SqlDatabaseReaderForChecks = (_, _, _, _, _, _) => throw new InvalidOperationException("A verified saved copy should suffice.");
        await service.IndexAsync(new(reader, Guid.NewGuid().ToString()), CancellationToken.None);
        var before = service.IndexOf(reader)!.Get(db)!;
        check(before.Generation == index.Get(db)!.Generation && !before.IsHot(IndexLedgerTier.Children),
            "Same server and login with different home databases share the saved index, with columns on disk");
        now = changed.Print;
        index.Put(BuildRichSqlUnit(service.Budget, service.Pool, db, "added", 1, 4,
            changed.Sync.ToBytes(), service.Store.ReadNumber()));
        await service.Store.Idle();
        check(index.Get(db)!.Generation > before.Generation, "The other connection saved a newer database");

        long? mark = null;
        foreach (var chip in new string?[] { db, null })
        {
            var initial = service.Search(new(reader, Guid.NewGuid().ToString(), "added", In: "names",
                Database: chip, Surface: "tab:changed"), CancellationToken.None);
            check(initial.Cold?.UnitsTotal == (chip is null ? names.Count : 1), "Cold search covers the selected scope");
            ObjectSearchMoreResult batch;
            do
            {
                batch = await service.SearchMoreAsync(new(reader, initial.Cold!.SearchId), CancellationToken.None);
                check(!batch.Partial && batch.Hits.Count == 0, "A changed database is not a search cutoff or a source of mixed-generation hits");
            } while (!batch.Done);
            check(batch is { ChangedDatabases: 1, StaleMark: > 0 } && (mark is null || mark == batch.StaleMark)
                && service.DueOf(reader).SequenceEqual([db]) && service.DueOf(writer).Count == 0,
                "A scoped or server-wide scan requests one freshness check on only the older connection");
            mark = batch.StaleMark;
        }
        var refreshed = await service.IndexAsync(new(reader, Guid.NewGuid().ToString(), Stale: true), CancellationToken.None);
        var expected = await SearchWithColdAsync(service, writer, "added", "tab:writer", database: db);
        var actual = await SearchWithColdAsync(service, reader, "added", "tab:changed", database: db);
        check(refreshed.Status.StaleMark is null && service.IndexOf(reader)!.Get(db)!.Generation == index.Get(db)!.Generation
            && expected.Count == 6 && actual.Order().SequenceEqual(expected.Order()),
            "After the targeted check both connections find the same table, procedure and four columns without a manual refresh");

        // Stop the scope-wide scan after its header pass and a single-database scan after its first child block.
        service.Limits.ColdIdleTimeout = TimeSpan.Zero;
        service.Limits.ColdSliceBytes = 1;
        var pending = new List<ObjectSearchMoreArgs>();
        foreach (var chip in new string?[] { null, db })
        {
            var started = service.Search(new(reader, Guid.NewGuid().ToString(), "added", In: "all",
                Database: chip, Surface: "tab:between" + chip), CancellationToken.None);
            var next = new ObjectSearchMoreArgs(reader, started.Cold!.SearchId);
            var first = await service.SearchMoreAsync(next, CancellationToken.None);
            check(!first.Done && first.UnitsDone == 0 && !first.Partial, "The scan still has work on disk");
            pending.Add(next);
        }
        service.Limits.ColdSliceBytes = long.MaxValue;
        // Even if the database fingerprint stayed the same, the old copy's cold blocks are gone.
        index.Put(BuildRichSqlUnit(service.Budget, service.Pool, db, "added", 1, 4,
            changed.Sync.ToBytes(), service.Store.ReadNumber()));
        await service.Store.Idle();
        foreach (var next in pending)
        {
            ObjectSearchMoreResult last;
            do last = await service.SearchMoreAsync(next, CancellationToken.None); while (!last.Done);
            check(last.ChangedDatabases == 1 && last.StaleMark > mark && !last.Partial && service.DueOf(reader).SequenceEqual([db]),
                "A replacement between scope or per-database slices gets a fresh mark instead of a cutoff");
        }
        await service.IndexAsync(new(reader, Guid.NewGuid().ToString(), Stale: true), CancellationToken.None);
        actual = await SearchWithColdAsync(service, reader, "added", "tab:changed", database: db);
        check(service.DueOf(reader).Count == 0 && actual.Order().SequenceEqual(expected.Order()),
            "An unchanged fingerprint still adopts the current saved generation with its columns");
    }

    // ---- 1. SQL Server startup reload loads Names only; cold search & on-demand lookup work ----

    private static async Task SqlTieredConnectAndColdUseAsync(Action<bool, string> check)
    {
        using var folder = new BigQueryReloadChecks.Folder();
        var host = new FakeSqlHost();
        var (sync, print) = MakeSqlSync(10, "sales");
        var syncBytes = sync.ToBytes();
        int beforeRestart;

        using (var first = NewService(folder, host))
        {
            var c1 = Guid.NewGuid().ToString();
            var scope = first.ScopeOf(c1, host.Profile(c1))!;
            var idx = first.IndexForChecks(c1, scope);
            var db = BuildRichSqlUnit(first.Budget, first.Pool, "SalesDb", "sales", tables: 6, columnsPerTable: 4, syncBytes, first.Store.ReadNumber());
            idx.Put(db);
            beforeRestart = idx.Objects;
            await first.Store.Idle();
            check(first.Store.Find(scope, IndexUnitKind.Database, "SalesDb") is not null,
                "T-4.1 setup: SQL Server database saved to store");
        }

        using (var second = NewService(folder, host))
        {
            var c2 = Guid.NewGuid().ToString();
            var serverReads = 0;
            second.SqlListDatabasesForChecks = (_, _) => Task.FromResult<List<string>>(["SalesDb"]);
            second.SqlFingerprintForChecks = (db, _) => Task.FromResult<SqlFingerprint?>(db == "SalesDb" ? print : null);
            second.SqlDatabaseReaderForChecks = (_, _, _, _, _, _) =>
            {
                Interlocked.Increment(ref serverReads);
                return Task.FromResult<DatabaseIndex?>(null);
            };
            var result = await second.IndexAsync(new(c2, Guid.NewGuid().ToString()), CancellationToken.None);
            await second.Store.Idle();

            var unit = second.IndexOf(c2)?.Get("SalesDb");
            check(result.Status.State == "ready" && serverReads == 0 && second.SqlReloads.Unchanged == 1 && second.SqlReloads.Stubs == 0
                && unit is { SaveWhenHeld: false, StubOnly: false }
                && unit.IsHot(IndexLedgerTier.Names)
                && !unit.IsHot(IndexLedgerTier.Children)
                && !unit.IsHot(IndexLedgerTier.Definitions)
                && !unit.IsHot(IndexLedgerTier.Listing)
                && unit.Extra.IsEmpty,
                $"T-4.1: SQL Server connect reloads Names only, leaving Children/Definitions/Listing cold (reads={serverReads}, hot={unit?.HotTiers})");

            // Hot search answers object names immediately without scanning disk.
            var hotTable = second.Search(new(c2, Guid.NewGuid().ToString(), "tbl_sales_000", false, false, false, "all", Database: "SalesDb"), CancellationToken.None);
            check(hotTable.Hits.Count == 1 && hotTable.Hits[0].Object.Name == "tbl_sales_000",
                "T-4.1: hot Names search finds SQL Server table immediately after tiered reload");

            check(beforeRestart == 31 && result.Status.Objects == beforeRestart && hotTable.Index.Objects == beforeRestart,
                $"Search Objects keeps all 6 tables, 24 columns and 1 procedure after restart ({beforeRestart} → {result.Status.Objects}, search {hotTable.Index.Objects})");

            // Cold search (T-5) finds cold columns and cold definitions on disk without warming tiers.
            var coldCol = await SearchWithColdAsync(second, c2, "col_sales_000_02", "tab:t4-sql-col", database: "SalesDb");
            var coldDef = await SearchWithColdAsync(second, c2, "def_marker_sales", "tab:t4-sql-def", database: "SalesDb");
            check(coldCol.Any(h => h.Contains("col_sales_000_02", StringComparison.Ordinal))
                && coldDef.Any(h => h.Contains("usp_sales_main", StringComparison.Ordinal))
                && !unit!.IsHot(IndexLedgerTier.Children) && !unit.IsHot(IndexLedgerTier.Definitions),
                $"T-4.1: cold search finds cold SQL Server columns and definitions while keeping tiers cold (col={coldCol.Count}, def={coldDef.Count})");

            // On-demand editor lookup (T-3c) loads cold Children cleanly.
            using (var prep = await second.PrepareSqlLanguageLookupAsync(c2, new Dictionary<string, IndexLedgerTier>(StringComparer.OrdinalIgnoreCase) { ["SalesDb"] = IndexLedgerTier.Children }, TimeSpan.FromSeconds(5), CancellationToken.None))
            {
                var lookup = second.Lookup(c2);
                var dbLookup = lookup?.Database("SalesDb");
                var colsHot = dbLookup?.Held is not null && unit!.IsHot(IndexLedgerTier.Children)
                    && dbLookup.Held.Table.Rows().Count(r => r.Kind == "column" && r.ParentName == "tbl_sales_000") == 4;
                check(second.IndexOf(c2)?.Objects == beforeRestart, "Loading columns into memory does not count them twice");
                check(colsHot,
                    $"T-4.1: on-demand editor lookup loads cold SQL Server Children (hot={unit?.HotTiers}, colsHot={colsHot})");
            }

            second.Forget(c2);
            await second.Store.Idle();
            check(second.Budget.Used == 0 && second.NamesCap.NamesStructuralBytes == 0,
                $"T-4.1: forgetting SQL Server connection releases all memory (used={second.Budget.Used}, names={second.NamesCap.NamesStructuralBytes})");
        }
    }

    // ---- 2. SQL Server over-cap startup: active tab priority -> UsedAt desc -> stubs ----

    private static async Task SqlOverCapPriorityAndStubsAsync(Action<bool, string> check)
    {
        using var folder = new BigQueryReloadChecks.Folder();
        var host = new FakeSqlHost();
        string[] dbNames = ["DbTab", "DbRecent", "DbMiddle", "DbOldest"];
        var prints = new Dictionary<string, SqlFingerprint>(StringComparer.Ordinal);
        var unitIds = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        long singleNamesBytes;

        using (var first = NewService(folder, host))
        {
            var c1 = Guid.NewGuid().ToString();
            var scope = first.ScopeOf(c1, host.Profile(c1))!;
            var idx = first.IndexForChecks(c1, scope);
            for (var i = 0; i < dbNames.Length; i++)
            {
                var (sync, print) = MakeSqlSync(100 + i, dbNames[i]);
                prints[dbNames[i]] = print;
                var db = BuildRichSqlUnit(first.Budget, first.Pool, dbNames[i], dbNames[i], tables: 200, columnsPerTable: 2, sync.ToBytes(), first.Store.ReadNumber());
                idx.Put(db);
            }
            await first.Store.Idle();
            foreach (var name in dbNames)
            {
                var u = first.Store.Find(scope, IndexUnitKind.Database, name)!;
                unitIds[name] = Convert.FromHexString(u.Name);
            }
            singleNamesBytes = IndexUnitCodec.PureNamesBytes(first.Store.Find(scope, IndexUnitKind.Database, "DbTab")!.Summary);
        }

        // Stamp distinct UsedAt: DbRecent newest (4000), DbMiddle (3000), DbOldest (2000), DbTab OLDEST (1000)
        // so active-tab priority on DbTab must beat recency.
        var usedAtMap = new Dictionary<string, long> { ["DbRecent"] = 4000, ["DbMiddle"] = 3000, ["DbOldest"] = 2000, ["DbTab"] = 1000 };
        foreach (var (name, usedAt) in usedAtMap)
            folder.Execute("INSERT OR REPLACE INTO unit_use (unit, used_at) VALUES (@id, @used)", ("@id", unitIds[name]), ("@used", usedAt));

        // Choose MemoryBytes so NamesCap (~limit/2) fits 2 units' runtime Names (including StringPool.EntryBytes per distinct
        // table name) and leaves 2 units as stubs without triggering background NamesCap eviction.
        var runtimeNamesPerUnit = singleNamesBytes + 200L * StringPool.EntryBytes;
        var limit = runtimeNamesPerUnit * 5 + 4096;
        host.Priority = ["DbTab"];
        using (var second = NewService(folder, host, new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
        {
            var c2 = Guid.NewGuid().ToString();
            var openedBlocks = new ConcurrentBag<string>();
            second.Store.UnitBlockOpening = (name, _, _) => openedBlocks.Add(name);
            var serverReads = 0;
            second.SqlListDatabasesForChecks = (_, _) => Task.FromResult<List<string>>([.. dbNames]);
            second.SqlFingerprintForChecks = (db, _) => Task.FromResult<SqlFingerprint?>(prints[db]);
            second.SqlDatabaseReaderForChecks = (_, _, _, _, _, _) =>
            {
                Interlocked.Increment(ref serverReads);
                return Task.FromResult<DatabaseIndex?>(null);
            };
            await second.IndexAsync(new(c2, Guid.NewGuid().ToString()), CancellationToken.None);
            await second.Store.Idle();
            second.Store.UnitBlockOpening = null;

            var tabUnit = second.IndexOf(c2)?.Get("DbTab");
            var recentUnit = second.IndexOf(c2)?.Get("DbRecent");
            var middleUnit = second.IndexOf(c2)?.Get("DbMiddle");
            var oldestUnit = second.IndexOf(c2)?.Get("DbOldest");

            var middleHex = Convert.ToHexString(unitIds["DbMiddle"]).ToLowerInvariant();
            var oldestHex = Convert.ToHexString(unitIds["DbOldest"]).ToLowerInvariant();
            var openedSet = new HashSet<string>(openedBlocks, StringComparer.OrdinalIgnoreCase);

            check(serverReads == 0 && second.SqlReloads.Unchanged == 4 && second.SqlReloads.Stubs == 2
                && tabUnit is { StubOnly: false } && tabUnit.IsHot(IndexLedgerTier.Names) && !tabUnit.IsHot(IndexLedgerTier.Children)
                && recentUnit is { StubOnly: false } && recentUnit.IsHot(IndexLedgerTier.Names) && !recentUnit.IsHot(IndexLedgerTier.Children)
                && middleUnit is { StubOnly: true } && !middleUnit.IsHot(IndexLedgerTier.Names) && middleUnit.Bytes == IndexStub.Bytes
                && oldestUnit is { StubOnly: true } && !oldestUnit.IsHot(IndexLedgerTier.Names) && oldestUnit.Bytes == IndexStub.Bytes,
                $"T-4.2: SQL over-cap prioritizes active tab (DbTab) then recency (DbRecent), leaving DbMiddle/DbOldest stub-only (reloads={second.SqlReloads}, tab={tabUnit?.HotTiers}, recent={recentUnit?.HotTiers}, mid={middleUnit?.StubOnly}, old={oldestUnit?.StubOnly})");

            check(second.IndexOf(c2)?.Objects == dbNames.Length * (200 + 400 + 1),
                "A database saved entirely on disk contributes all its names and children to the index count");
            check(!openedSet.Contains(middleHex) && !openedSet.Contains(oldestHex),
                "T-4.2: over-cap stub-only SQL Server databases never open or decrypt any block at connect");

            // Cold search finds objects and definitions inside stub-only DbOldest on disk.
            var stubHits = await SearchWithColdAsync(second, c2, "tbl_DbOldest_005", "tab:t4-sql-stub-name", database: "DbOldest");
            var stubDefHits = await SearchWithColdAsync(second, c2, "def_marker_DbOldest", "tab:t4-sql-stub-def", database: "DbOldest");
            check(stubHits.Any(h => h.Contains("tbl_DbOldest_005", StringComparison.Ordinal))
                && stubDefHits.Any(h => h.Contains("usp_DbOldest_main", StringComparison.Ordinal)),
                $"T-4.2: cold search finds tables and definitions inside stub-only SQL Server DB (names={stubHits.Count}, defs={stubDefHits.Count})");

            // On-demand part load wakes stub-only DbOldest's Names tier cleanly.
            var wake = await second.LoadPartAsync(c2, "DbOldest", IndexLedgerTier.Names);
            var hotAfterWake = second.Search(new(c2, Guid.NewGuid().ToString(), "tbl_DbOldest_005", false, false, false, "all", Database: "DbOldest"), CancellationToken.None);
            check(wake == PartLoadOutcome.Attached && oldestUnit!.IsHot(IndexLedgerTier.Names) && !oldestUnit.StubOnly && hotAfterWake.Hits.Count == 1,
                $"T-4.2: waking stub-only SQL Server DB loads Names cleanly and serves hot search (wake={wake}, hot={oldestUnit?.HotTiers}, hits={hotAfterWake.Hits.Count})");

            middleUnit!.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            tabUnit!.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            check(second.IndexOf(c2)?.Objects == (dbNames.Length - 2) * (200 + 400 + 1) + middleUnit.Table.Count + tabUnit.Table.Count,
                "Losing the saved copy removes only the entries no longer in memory from the count");

            second.Forget(c2);
            await second.Store.Idle();
            check(second.Budget.Used == 0, $"T-4.2: forgetting connection releases all memory (used={second.Budget.Used})");
        }
    }

    // ---- 3. BigQuery startup reload loads Names only; Pass 1 decides unchanged without loading cold parts ----

    private static async Task BigQueryTieredConnectAndPass1Async(Action<bool, string> check)
    {
        using var folder = new BigQueryReloadChecks.Folder();
        var source = new BigQueryReloadChecks.Source();
        source.Add(Billing, "sales",
            new BigQueryReloadChecks.Item("TABLE", "orders", 1_700_000_000_000, Columns: 5),
            new BigQueryReloadChecks.Item("VIEW", "v_orders", 1_700_000_000_100, Columns: 2));
        source.Add("proj-star", "analytics",
            new BigQueryReloadChecks.Item("TABLE", "events", 1_700_000_000_200, Columns: 4));
        source.Add("proj-disc", "d1",
            new BigQueryReloadChecks.Item("TABLE", "raw_logs", 1_700_000_000_300, Columns: 4));

        using (var first = NewService(folder))
        {
            await BuildBqAsync(first, source, Guid.NewGuid().ToString(), starred: ["proj-star"]);
            await first.Store.Idle();
        }

        source.Reset();
        using (var second = NewService(folder))
        {
            var id = Guid.NewGuid().ToString();
            await BuildBqAsync(second, source, id, starred: ["proj-star"]);
            await second.Store.Idle();

            var sales = second.IndexOf(id)?.Get(Billing + "\u0001sales");
            var analytics = second.IndexOf(id)?.Get("proj-star\u0001analytics");
            var d1 = second.IndexOf(id)?.Get("proj-disc\u0001d1");
            check(second.SavedLoads is { Loaded: 3, Unchanged: 3, Stubs: 0, Budget: 0, Refused: 0 }
                && source.TableCalls == 0 && source.RoutineCalls == 0
                && sales is { SaveWhenHeld: false } && sales.IsHot(IndexLedgerTier.Names) && !sales.IsHot(IndexLedgerTier.Children) && !sales.IsHot(IndexLedgerTier.Definitions)
                && analytics is { SaveWhenHeld: false } && analytics.IsHot(IndexLedgerTier.Names) && !analytics.IsHot(IndexLedgerTier.Children)
                && d1 is { SaveWhenHeld: false } && d1.IsHot(IndexLedgerTier.Names) && !d1.IsHot(IndexLedgerTier.Children),
                $"T-4.3: BigQuery connect reloads Names only and Pass 1 decides unchanged without loading cold parts ({second.SavedLoads}, tables={source.TableCalls}, salesHot={sales?.HotTiers})");

            // Cold search finds cold columns and cold view definition on disk while keeping tiers cold.
            var coldCols = await SearchWithColdAsync(second, id, "col_4", "tab:t4-bq-col", project: Billing, dataset: "sales", bigQuery: true);
            var coldView = await SearchWithColdAsync(second, id, "reload_view_marker", "tab:t4-bq-def", project: Billing, dataset: "sales", bigQuery: true);
            check(coldCols.Count >= 1 && coldView.Any(h => h.Contains("v_orders", StringComparison.Ordinal))
                && !sales!.IsHot(IndexLedgerTier.Children) && !sales.IsHot(IndexLedgerTier.Definitions),
                $"T-4.3: BigQuery cold search finds cold columns and view definitions without warming tiers (cols={coldCols.Count}, defs={coldView.Count})");

            // On-demand part load attaches Children + Definitions cleanly.
            var attached = await second.LoadPartAsync(id, Billing + "\u0001sales", IndexLedgerTier.Children | IndexLedgerTier.Definitions);
            check(attached == PartLoadOutcome.Attached && sales!.IsHot(IndexLedgerTier.Children) && sales.IsHot(IndexLedgerTier.Definitions),
                $"T-4.3: on-demand LoadPartAsync attaches BigQuery Children and Definitions (outcome={attached}, hot={sales?.HotTiers})");

            second.Forget(id);
            await second.Store.Idle();
            check(second.Budget.Used == 0, $"T-4.3: forgetting BigQuery connection releases all memory (used={second.Budget.Used})");
        }
    }

    // ---- 4. BigQuery over-cap startup: billing -> starred -> recency, stubs with zero cliff ----

    private static async Task BigQueryOverCapOrderAndNoCliffAsync(Action<bool, string> check)
    {
        using var folder = new BigQueryReloadChecks.Folder();
        var source = new BigQueryReloadChecks.Source();
        BigQueryReloadChecks.Item[] TablesFor(string tag) =>
            [.. Enumerable.Range(0, 120).Select(i => new BigQueryReloadChecks.Item("TABLE", $"tbl_{tag}_{i:D3}", 1_700_000_000_000 + i, Columns: 2))];

        source.Add(Billing, "b1", TablesFor("b1"));
        source.Add("proj-star", "s1", TablesFor("s1"));
        source.Add("proj-disc", "d_recent", TablesFor("d_recent"));
        source.Add("proj-disc", "d_mid", TablesFor("d_mid"));
        source.Add("proj-disc", "d_old", TablesFor("d_old"));

        var unitIds = new Dictionary<string, byte[]>(StringComparer.Ordinal);
        long singleNamesBytes;
        using (var first = NewService(folder))
        {
            var id = Guid.NewGuid().ToString();
            await BuildBqAsync(first, source, id, starred: ["proj-star"]);
            await first.Store.Idle();
            var scope = first.IndexOf(id)!.Sink!.Scope;
            foreach (var (proj, ds) in new[] { (Billing, "b1"), ("proj-star", "s1"), ("proj-disc", "d_recent"), ("proj-disc", "d_mid"), ("proj-disc", "d_old") })
                unitIds[proj + "." + ds] = Convert.FromHexString(first.Store.Find(scope, IndexUnitKind.Dataset, proj, ds)!.Name);
            singleNamesBytes = IndexUnitCodec.PureNamesBytes(first.Store.Find(scope, IndexUnitKind.Dataset, Billing, "b1")!.Summary);
        }

        // Billing and starred have the OLDEST UsedAt so billing -> starred priority MUST override recency.
        // Among discovered datasets, d_recent > d_mid > d_old by UsedAt desc.
        var usedAt = new Dictionary<string, long>
        {
            [Billing + ".b1"] = 1000,
            ["proj-star.s1"] = 1500,
            ["proj-disc.d_recent"] = 5000,
            ["proj-disc.d_mid"] = 3000,
            ["proj-disc.d_old"] = 2000
        };
        foreach (var (k, v) in usedAt)
            folder.Execute("INSERT OR REPLACE INTO unit_use (unit, used_at) VALUES (@id, @used)", ("@id", unitIds[k]), ("@used", v));

        // NamesCap (~limit/2) fits 3 datasets' runtime Names (including StringPool.EntryBytes per distinct table name):
        // billing.b1, proj-star.s1, proj-disc.d_recent load Names; proj-disc.d_mid and proj-disc.d_old stay stub-only.
        var runtimeNamesPerUnit = singleNamesBytes + 120L * StringPool.EntryBytes;
        var limit = runtimeNamesPerUnit * 7 + 4096;
        source.Reset();
        using (var second = NewService(folder, limits: new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
        {
            var id = Guid.NewGuid().ToString();
            var opened = new ConcurrentBag<string>();
            second.Store.UnitBlockOpening = (name, _, _) => opened.Add(name);
            var batchBefore = second.Store.NamesBlockBatchQueries;
            await BuildBqAsync(second, source, id, starred: ["proj-star"]);
            await second.Store.Idle();
            second.Store.UnitBlockOpening = null;

            var b1 = second.IndexOf(id)?.Get(Billing + "\u0001b1");
            var s1 = second.IndexOf(id)?.Get("proj-star\u0001s1");
            var dRecent = second.IndexOf(id)?.Get("proj-disc\u0001d_recent");
            var dMid = second.IndexOf(id)?.Get("proj-disc\u0001d_mid");
            var dOld = second.IndexOf(id)?.Get("proj-disc\u0001d_old");

            var openedSet = new HashSet<string>(opened, StringComparer.OrdinalIgnoreCase);
            var midHex = Convert.ToHexString(unitIds["proj-disc.d_mid"]).ToLowerInvariant();
            var oldHex = Convert.ToHexString(unitIds["proj-disc.d_old"]).ToLowerInvariant();

            check(second.SavedLoads is { Loaded: 5, Stubs: 2, Budget: 0, Refused: 0, Unchanged: 5 }
                && source.TableCalls == 0 && second.Store.NamesBlockBatchQueries > batchBefore
                && b1 is { StubOnly: false } && b1.IsHot(IndexLedgerTier.Names) && !b1.IsHot(IndexLedgerTier.Children)
                && s1 is { StubOnly: false } && s1.IsHot(IndexLedgerTier.Names) && !s1.IsHot(IndexLedgerTier.Children)
                && dRecent is { StubOnly: false } && dRecent.IsHot(IndexLedgerTier.Names) && !dRecent.IsHot(IndexLedgerTier.Children)
                && dMid is { StubOnly: true } && dMid.Bytes == IndexStub.Bytes
                && dOld is { StubOnly: true } && dOld.Bytes == IndexStub.Bytes,
                $"T-4.4: BigQuery over-cap orders billing -> starred -> UsedAt desc, leaves tail stub-only with zero cliff ({second.SavedLoads}, tables={source.TableCalls}, b1={b1?.StubOnly}, s1={s1?.StubOnly}, dRecent={dRecent?.StubOnly}, dMid={dMid?.StubOnly}, dOld={dOld?.StubOnly})");

            check(!openedSet.Contains(midHex) && !openedSet.Contains(oldHex),
                "T-4.4: over-cap stub-only BigQuery datasets never open or decrypt any block at connect");

            // Cold search and on-demand wake work on stub-only d_old.
            var coldHit = await SearchWithColdAsync(second, id, "tbl_d_old_010", "tab:t4-bq-stub", project: "proj-disc", dataset: "d_old", bigQuery: true);
            var wake = await second.LoadPartAsync(id, "proj-disc\u0001d_old", IndexLedgerTier.Names);
            check(coldHit.Any(h => h.Contains("tbl_d_old_010", StringComparison.Ordinal))
                && wake == PartLoadOutcome.Attached && dOld!.IsHot(IndexLedgerTier.Names),
                $"T-4.4: stub-only BigQuery dataset supports cold search and on-demand Names wake (cold={coldHit.Count}, wake={wake})");

            second.Forget(id);
            await second.Store.Idle();
            check(second.Budget.Used == 0, $"T-4.4: forgetting connection releases all memory (used={second.Budget.Used})");
        }
    }

    // ---- 5. Generation replaced mid-two-step startup (SQL Server & BigQuery) ----

    private static async Task GenerationReplacedMidTwoStepStartupAsync(Action<bool, string> check)
    {
        // 5a: SQL Server — generation replaced between header query and FetchNamesBlocks:
        // DbFits is replaced by a new generation that still fits remaining Names cap -> re-reads units row and loads new Names.
        // DbGrew is replaced by a much larger generation that exceeds remaining Names cap -> downgrades to stub-only.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (syncFits1, printFits1) = MakeSqlSync(201, "fits-v1");
            var (syncFits2, printFits2) = MakeSqlSync(201, "fits-v2");
            var (syncGrew1, printGrew1) = MakeSqlSync(202, "grew-v1");
            var (syncGrew2, printGrew2) = MakeSqlSync(202, "grew-v2");
            var (syncTail, printTail) = MakeSqlSync(203, "tail");
            long unitNamesBytes;

            using (var first = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = first.ScopeOf(c1, host.Profile(c1))!;
                var idx = first.IndexForChecks(c1, scope);
                idx.Put(BuildRichSqlUnit(first.Budget, first.Pool, "DbFits", "fits_v1", tables: 120, columnsPerTable: 2, syncFits1.ToBytes(), first.Store.ReadNumber()));
                idx.Put(BuildRichSqlUnit(first.Budget, first.Pool, "DbGrew", "grew_v1", tables: 120, columnsPerTable: 2, syncGrew1.ToBytes(), first.Store.ReadNumber()));
                idx.Put(BuildRichSqlUnit(first.Budget, first.Pool, "DbTail", "tail_v1", tables: 300, columnsPerTable: 2, syncTail.ToBytes(), first.Store.ReadNumber()));
                await first.Store.Idle();
                unitNamesBytes = IndexUnitCodec.StartupNamesEstimate(first.Store.Find(scope, IndexUnitKind.Database, "DbFits")!.Summary);
            }

            // Limit puts total over NamesCap (because DbTail is large), while DbFits + DbGrew initially fit the prefix (~2.5x unitNamesBytes).
            var limit = unitNamesBytes * 5 + 8192;
            host.Priority = ["DbFits", "DbGrew"];
            using (var second = NewService(folder, host, new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
            {
                var c2 = Guid.NewGuid().ToString();
                var writerConn = Guid.NewGuid().ToString();
                var replacedFired = false;
                second.BeforeStartupNamesFetchForChecks = scope =>
                {
                    if (replacedFired) return;
                    replacedFired = true;
                    // Save newer generations of DbFits (same size -> still fits!) and DbGrew (3x larger -> exceeds remaining cap!).
                    var writerIdx = second.IndexForChecks(writerConn, scope);
                    writerIdx.Put(BuildRichSqlUnit(second.Budget, second.Pool, "DbFits", "fits_v2", tables: 120, columnsPerTable: 2, syncFits2.ToBytes(), second.Store.ReadNumber()));
                    writerIdx.Put(BuildRichSqlUnit(second.Budget, second.Pool, "DbGrew", "grew_v2", tables: 400, columnsPerTable: 2, syncGrew2.ToBytes(), second.Store.ReadNumber()));
                    second.Store.Idle().GetAwaiter().GetResult();
                    second.Forget(writerConn);
                    second.Store.Idle().GetAwaiter().GetResult();
                };
                second.SqlListDatabasesForChecks = (_, _) => Task.FromResult<List<string>>(["DbFits", "DbGrew", "DbTail"]);
                second.SqlFingerprintForChecks = (db, _) => Task.FromResult<SqlFingerprint?>(db switch
                {
                    "DbFits" => printFits2,
                    "DbGrew" => printGrew2,
                    _ => printTail
                });
                second.SqlDatabaseReaderForChecks = (_, _, _, _, _, _) => Task.FromResult<DatabaseIndex?>(null);
                await second.IndexAsync(new(c2, Guid.NewGuid().ToString()), CancellationToken.None);
                await second.Store.Idle();

                var fitsUnit = second.IndexOf(c2)?.Get("DbFits");
                var grewUnit = second.IndexOf(c2)?.Get("DbGrew");
                var tailUnit = second.IndexOf(c2)?.Get("DbTail");
                var hitsV2 = second.Search(new(c2, Guid.NewGuid().ToString(), "tbl_fits_v2_000", false, false, false, "all", Database: "DbFits"), CancellationToken.None);
                check(replacedFired
                    && fitsUnit is { StubOnly: false } && fitsUnit.IsHot(IndexLedgerTier.Names) && hitsV2.Hits.Count == 1
                    && grewUnit is { StubOnly: true } && grewUnit.Sync.Span.SequenceEqual(syncGrew2.ToBytes())
                    && tailUnit is { StubOnly: true },
                    $"T-4.5a: SQL mid-two-step generation replacement loads new fitting gen (DbFits v2) and downgrades oversized gen (DbGrew v2) to stub (fitsHot={fitsUnit?.HotTiers}, hitsV2={hitsV2.Hits.Count}, grewStub={grewUnit?.StubOnly}, tailStub={tailUnit?.StubOnly})");
                second.Forget(c2);
                await second.Store.Idle();
            }
        }

        // 5b: BigQuery — generation replaced between header listing and FetchNamesBlocks on over-cap startup.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var source = new BigQueryReloadChecks.Source();
            source.Add(Billing, "ds_fit", [.. Enumerable.Range(0, 80).Select(i => new BigQueryReloadChecks.Item("TABLE", $"v1_tbl_{i:D3}", 1_700_000_000_000 + i, Columns: 2))]);
            source.Add("proj-disc", "ds_tail", [.. Enumerable.Range(0, 260).Select(i => new BigQueryReloadChecks.Item("TABLE", $"tail_tbl_{i:D3}", 1_700_000_000_000 + i, Columns: 2))]);

            long fitNamesBytes;
            using (var first = NewService(folder))
            {
                var id = Guid.NewGuid().ToString();
                await BuildBqAsync(first, source, id);
                await first.Store.Idle();
                var scope = first.IndexOf(id)!.Sink!.Scope;
                fitNamesBytes = IndexUnitCodec.PureNamesBytes(first.Store.Find(scope, IndexUnitKind.Dataset, Billing, "ds_fit")!.Summary);
            }

            // Update source's ds_fit to v2 before the concurrent save runs.
            source.Add(Billing, "ds_fit", [.. Enumerable.Range(0, 80).Select(i => new BigQueryReloadChecks.Item("TABLE", $"v2_tbl_{i:D3}", 1_700_000_100_000 + i, Columns: 2))]);
            var limit = fitNamesBytes * 3 + 4096;
            source.Reset();
            using (var second = NewService(folder, limits: new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
            {
                var id = Guid.NewGuid().ToString();
                var replaced = false;
                second.BeforeStartupNamesFetchForChecks = _ =>
                {
                    if (replaced) return;
                    replaced = true;
                    // Another connection on the same store saves a newer generation of ds_fit between header query and FetchNamesBlocks.
                    var oid = Guid.NewGuid().ToString();
                    second.IndexBigQueryAsync(new(oid, Guid.NewGuid().ToString(), Scope: new(Billing, "ds_fit")), source, CancellationToken.None).GetAwaiter().GetResult();
                    second.Store.Idle().GetAwaiter().GetResult();
                    second.Forget(oid);
                    second.Store.Idle().GetAwaiter().GetResult();
                };
                await BuildBqAsync(second, source, id);
                await second.Store.Idle();

                var fitUnit = second.IndexOf(id)?.Get(Billing + "\u0001ds_fit");
                var tailUnit = second.IndexOf(id)?.Get("proj-disc\u0001ds_tail");
                var v2Hits = second.Search(new(id, Guid.NewGuid().ToString(), "v2_tbl_000", false, false, false, "all", Project: Billing, Dataset: "ds_fit"), CancellationToken.None, bigQuery: true);
                check(replaced && fitUnit is { StubOnly: false } && fitUnit.IsHot(IndexLedgerTier.Names) && v2Hits.Hits.Count == 1
                    && tailUnit is { StubOnly: true },
                    $"T-4.5b: BigQuery mid-two-step generation replacement re-reads units row and loads v2 Names while tail stays stub (replaced={replaced}, v2Hits={v2Hits.Hits.Count}, tailStub={tailUnit?.StubOnly})");
                second.Forget(id);
                await second.Store.Idle();
            }
        }
    }

    // ---- 6. BigQuery Pass 2 shares build allowance (outgrow to read-alone + zero hold-and-wait on admission) ----

    private static async Task BigQueryPass2BuildAllowanceSharingAsync(Action<bool, string> check)
    {
        // 6a: Concurrent Pass 2 readers share NetBuildAllowance, outgrow when together past allowance, and finish in read-alone without touching interactive reserve.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var source = new BigQueryReloadChecks.Source();
            // Two datasets with rich columns (~230 KB each in transient details) under a 1.5 MiB limit (NetBuildAllowance ~336 KiB,
            // ReadAloneBound ~768 KiB): together during concurrent Pass 2 they exceed NetBuildAllowance, triggering outgrow -> read-alone.
            BigQueryReloadChecks.Item[] RichTables(string prefix) =>
                [.. Enumerable.Range(0, 45).Select(i => new BigQueryReloadChecks.Item("TABLE", $"{prefix}_t{i:D2}", 1_700_000_000_000 + i, Columns: 40))];
            source.Add(Billing, "ds_a", RichTables("a"));
            source.Add(Billing, "ds_b", RichTables("b"));

            var limit = 1_536 * 1024L; // 1.5 MiB: NetBuildAllowance ~336 KiB, HeldBack = 288 KiB
            using var service = NewService(folder, limits: new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare });
            var id = Guid.NewGuid().ToString();
            // Each normal read parks at _t30 until any reader's token is cancelled (CancelOutgrown cancels an outgrown reader's), so in
            // any schedule both readers hold their other tables' charges at once; after that nothing parks, so read-alone runs through.
            var outgrew = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var gateTimedOut = 0;
            var maxActiveReaders = 0;
            var interactiveFloorViolated = 0;
            var minKeepFree = service.Limits.Shares.HeldBack;

            source.OnTable = async (_, dataset, table, token) =>
            {
                token.Register(() => outgrew.TrySetResult());
                var readers = service.BuildCoordinator.ActiveReaders;
                int prev;
                while (readers > (prev = Volatile.Read(ref maxActiveReaders)))
                    Interlocked.CompareExchange(ref maxActiveReaders, readers, prev);
                if (service.Budget.Free < minKeepFree)
                    Interlocked.Exchange(ref interactiveFloorViolated, 1);
                if (table.EndsWith("_t30", StringComparison.Ordinal) && !outgrew.Task.IsCompleted)
                {
                    // Bounded only so a Pass 2 that stopped sharing or outgrowing fails the check instead of hanging the suite.
                    try { await outgrew.Task.WaitAsync(TimeSpan.FromSeconds(60), token); }
                    catch (TimeoutException) { Interlocked.Exchange(ref gateTimedOut, 1); outgrew.TrySetResult(); }
                }
            };

            var res = await BuildBqAsync(service, source, id, allProjects: false);
            await service.Store.Idle();

            var uA = service.IndexOf(id)?.Get(Billing + "\u0001ds_a");
            var uB = service.IndexOf(id)?.Get(Billing + "\u0001ds_b");
            check(res.Status.State == "ready"
                && gateTimedOut == 0
                && maxActiveReaders >= 2
                && service.BuildCoordinator.OutgrowCount >= 1
                && service.BuildCoordinator.ReadAloneCount >= 1
                && service.BuildCoordinator.ActiveReaders == 0
                && service.BuildCoordinator.ActiveBuildBytes == 0
                && !service.BuildCoordinator.ReadAloneActive
                && interactiveFloorViolated == 0
                && uA is { Detailed: true } && uB is { Detailed: true },
                $"T-4.6a: concurrent BigQuery Pass 2 shares build allowance, outgrows to read-alone, and respects interactive reserve (gateTimedOut={gateTimedOut}, readers={maxActiveReaders}, outgrows={service.BuildCoordinator.OutgrowCount}, readAlone={service.BuildCoordinator.ReadAloneCount}, active={service.BuildCoordinator.ActiveBuildBytes}, floorViolated={interactiveFloorViolated})");

            service.Forget(id);
            await service.Store.Idle();
            check(service.Budget.Used == 0, $"T-4.6a: forgetting connection releases all memory (used={service.Budget.Used})");
        }

        // 6b: Zero hold-and-wait on admission when Pass 2 encounters a cold dataset (Children evicted between Pass 1 and Pass 2).
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var source = new BigQueryReloadChecks.Source();
            source.Add(Billing, "ds_warm",
                new BigQueryReloadChecks.Item("TABLE", "t_keep", 1_700_000_000_000, Columns: 3),
                new BigQueryReloadChecks.Item("TABLE", "t_new", 1_700_000_000_001, Columns: 3));

            using (var first = NewService(folder))
            {
                await BuildBqAsync(first, source, Guid.NewGuid().ToString(), allProjects: false);
                await first.Store.Idle();
            }

            // Change t_new's Created timestamp so Pass 1 keeps t_keep and schedules Pass 2 for t_new.
            source.Add(Billing, "ds_warm",
                new BigQueryReloadChecks.Item("TABLE", "t_keep", 1_700_000_000_000, Columns: 3),
                new BigQueryReloadChecks.Item("TABLE", "t_new", 1_700_000_999_000, Columns: 4));
            source.Reset();

            using (var second = NewService(folder))
            {
                var id = Guid.NewGuid().ToString();
                var partLoadsBeforePass1 = 0;
                var partLoadsInPass2 = 0;
                var maxActiveReadersDuringPartLoad = 0;
                var readAloneDuringPartLoad = false;
                var pass1Done = false;

                second.NamesHeld = (_, ds) =>
                {
                    if (ds != "ds_warm") return;
                    pass1Done = true;
                    // Flush Pass 1's pending dataset to disk and evict its Children tier BEFORE Pass 2 (DetailAsync) runs,
                    // exercising DetailAsync's own cold-part warming outside coordinator!
                    second.FlushPendingPass2ForTestsAsync().GetAwaiter().GetResult();
                    second.Store.Idle().GetAwaiter().GetResult();
                    var u = second.IndexOf(id)?.Get(Billing + "\u0001ds_warm");
                    if (u is not null && u.IsHot(IndexLedgerTier.Children))
                        second.IndexOf(id)!.Evict(u, IndexLedgerTier.Children);
                };
                second.BeforePartLoadForChecks = (_, _, _, _) =>
                {
                    // Both Pass 1 (warming Names-only reloaded unit) and Pass 2 (warming Children evicted after Pass 1)
                    // MUST hold zero coordinator leases while awaiting admission (no hold-and-wait!).
                    if (pass1Done) Interlocked.Increment(ref partLoadsInPass2);
                    else Interlocked.Increment(ref partLoadsBeforePass1);
                    var readers = second.BuildCoordinator.ActiveReaders;
                    if (readers > maxActiveReadersDuringPartLoad) maxActiveReadersDuringPartLoad = readers;
                    if (second.BuildCoordinator.ReadAloneActive) readAloneDuringPartLoad = true;
                    return Task.CompletedTask;
                };

                var res = await BuildBqAsync(second, source, id, allProjects: false);
                await second.Store.Idle();

                check(res.Status.State == "ready" && pass1Done && partLoadsBeforePass1 > 0 && partLoadsInPass2 > 0
                    && maxActiveReadersDuringPartLoad == 0 && !readAloneDuringPartLoad
                    && source.TablesOf.GetValueOrDefault(Billing + ".ds_warm") == 1,
                    $"T-4.6b: warming cold parts in Pass 1 and Pass 2 (DetailAsync) never holds a coordinator lease while awaiting admission (pass1Loads={partLoadsBeforePass1}, pass2Loads={partLoadsInPass2}, maxReaders={maxActiveReadersDuringPartLoad}, readAlone={readAloneDuringPartLoad}, tables={source.TablesOf.GetValueOrDefault(Billing + ".ds_warm")})");

                second.Forget(id);
                await second.Store.Idle();
                check(second.Budget.Used == 0, $"T-4.6b: forgetting connection releases all memory (used={second.Budget.Used})");
            }
        }
    }

    // ---- 7. SQL Server left-out definitions re-read under admission rule ----

    private static async Task SqlLeftOutDefinitionsAdmissionRuleAsync(Action<bool, string> check)
    {
        using var folder = new BigQueryReloadChecks.Folder();
        var host = new FakeSqlHost();
        var (syncEvict, printEvict) = MakeSqlSync(301, "evictable");
        var (syncLeft, printLeft) = MakeSqlSync(302, "leftout");

        // Save LeftOutDb (with LeftOut = 1 and NeededBytes = 80 KB) and EvictableDb (large, ~600 KB) to store.
        long leftOutNeed = 80 * 1024L;
        using (var first = NewService(folder, host))
        {
            var c1 = Guid.NewGuid().ToString();
            var scope = first.ScopeOf(c1, host.Profile(c1))!;
            var idx = first.IndexForChecks(c1, scope);
            var evictUnit = BuildRichSqlUnit(first.Budget, first.Pool, "EvictableDb", "evict", tables: 120, columnsPerTable: 6, syncEvict.ToBytes(), first.Store.ReadNumber(), defRepeat: 20);
            var leftUnit = BuildRichSqlUnit(first.Budget, first.Pool, "LeftOutDb", "leftout", tables: 5, columnsPerTable: 2, syncLeft.ToBytes(), first.Store.ReadNumber(), leftOut: 1, neededBytes: leftOutNeed);
            idx.Put(evictUnit);
            idx.Put(leftUnit);
            await first.Store.Idle();
            var savedLeft = first.Store.Find(scope, IndexUnitKind.Database, "LeftOutDb")!;
            check((savedLeft.Summary.Flags & IndexUnitSummary.Flag.LeftOut) != 0 && savedLeft.Summary.NeededBytes == leftOutNeed,
                $"T-4.7 setup: LeftOutDb saved with Flag.LeftOut and NeededBytes={savedLeft.Summary.NeededBytes}");
        }

        // Set MemoryBytes = 1 MiB (NamesReserveBytes = 256 KiB, HeldBack = 192 KiB).
        // Load EvictableDb whole into another connection (evictable!) + charge extra non-evictable filler so
        // budget.Free < NamesReserveBytes (old formula `budget.Free >= NamesReserveBytes + bytes` would be FALSE!),
        // while FreeRetryRoomBytes(NamesReserveBytes) (which includes EvictableDb!) is > leftOutNeed!
        var limit = 1024 * 1024L;
        using (var second = NewService(folder, host, new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
        {
            var cOther = Guid.NewGuid().ToString();
            var scope = second.ScopeOf(cOther, host.Profile(cOther))!;
            var otherIdx = second.IndexForChecks(cOther, scope);
            var evictSaved = second.Store.Find(scope, IndexUnitKind.Database, "EvictableDb")!;
            var loadedEvict = second.Store.Load(evictSaved, otherIdx, second.Limits, second.Pool, children: true);
            check(loadedEvict.Value is not null, "T-4.7: EvictableDb loaded whole into sibling connection");
            loadedEvict.Value!.Sync = syncEvict.ToBytes();
            otherIdx.Put(loadedEvict.Value);

            // Take an extra budget hold so budget.Free is strictly BELOW NamesReserveBytes, while EvictableDb's evictable bytes keep FreeRetryRoomBytes > leftOutNeed.
            var extraHold = Math.Max(0, second.Budget.Free - second.Limits.NamesReserveBytes + 32 * 1024L);
            check(second.Budget.TryTake(extraHold), "T-4.7: took filler charge to put budget.Free below NamesReserveBytes");
            try
            {
                var savedLeft = second.Store.Find(scope, IndexUnitKind.Database, "LeftOutDb")!;
                var freeRoom = second.FreeRetryRoomBytes(second.Limits.NamesReserveBytes);
                check(second.Budget.Free < second.Limits.NamesReserveBytes && freeRoom > leftOutNeed,
                    $"T-4.7: budget.Free ({second.Budget.Free}) < NamesReserveBytes ({second.Limits.NamesReserveBytes}) while FreeRetryRoomBytes ({freeRoom}) > leftOutNeed ({leftOutNeed})");
                check(second.ShouldRecoverUnchanged(savedLeft.Summary, 0),
                    "T-4.7: admission rule admits LeftOutDb re-read when evictable tiers provide room above NamesReserveBytes");

                // Reloading LeftOutDb via IndexAsync must trigger "whole", automatically evict evictable lower tiers and
                // reserve room above NamesReserveBytes BEFORE DatabaseReader starts (zero manual EvictBytes!), so recovery succeeds!
                var c2 = Guid.NewGuid().ToString();
                var outcomes = new ConcurrentDictionary<string, string>(StringComparer.Ordinal);
                var wholeReads = 0;
                long freeAtReaderStart = -1;
                var chargedTextsAndDefs = false;
                var evictionsBefore = second.EvictionCounts.Evictions;
                second.ReloadOutcome = (db, o) => outcomes[db] = o;
                second.SqlListDatabasesForChecks = (_, _) => Task.FromResult<List<string>>(["LeftOutDb"]);
                second.SqlFingerprintForChecks = (_, _) => Task.FromResult<SqlFingerprint?>(printLeft);
                second.SqlDatabaseReaderForChecks = (_, db, _, _, reader, _) =>
                {
                    Interlocked.Increment(ref wholeReads);
                    freeAtReaderStart = second.Budget.Free;
                    // Verify the recovery reservation actually covers charging fresh StringPool names AND a 24 KiB definition
                    // through reader.LeaseForChecks against NamesReserveBytes (not just budget.Force!).
                    if (reader.LeaseForChecks is { } lease)
                    {
                        var pooledObjs = new List<object>();
                        var ok = true;
                        for (var i = 0; i < 20 && ok; i++)
                        {
                            ok = lease.TryAcquireText(second.Pool, $"fresh_unpooled_name_{i:D3}", extraKeepFree: 0, out var got, out _, allowOutgrow: false);
                            if (got is not null) pooledObjs.Add(got);
                        }
                        if (ok)
                        {
                            ok = lease.TryAcquireText(second.Pool, new string('R', 12_000), extraKeepFree: second.Limits.NamesReserveBytes, out var gotDef, out _, allowOutgrow: false);
                            if (gotDef is not null) pooledObjs.Add(gotDef);
                        }
                        chargedTextsAndDefs = ok;
                        if (pooledObjs.Count > 0) second.Pool.Release(pooledObjs);
                    }
                    return Task.FromResult<DatabaseIndex?>(BuildRichSqlUnit(second.Budget, second.Pool, db, "leftout_recovered", tables: 5, columnsPerTable: 2, syncLeft.ToBytes(), reader.Number, leftOut: 0));
                };
                await second.IndexAsync(new(c2, Guid.NewGuid().ToString()), CancellationToken.None);
                await second.Store.Idle();
                check(outcomes.GetValueOrDefault("LeftOutDb") == "whole" && wholeReads == 1
                    && freeAtReaderStart >= second.Limits.NamesReserveBytes && chargedTextsAndDefs
                    && second.EvictionCounts.Evictions > evictionsBefore
                    && second.IndexOf(c2)?.Get("LeftOutDb")?.LeftOut == 0,
                    $"T-4.7: SQL reload automatically evicts & reserves above NamesReserveBytes for unpooled texts + definitions before recovering LeftOutDb (outcome={outcomes.GetValueOrDefault("LeftOutDb")}, reads={wholeReads}, freeAtStart={freeAtReaderStart}, reserve={second.Limits.NamesReserveBytes}, charged={chargedTextsAndDefs}, evictions={second.EvictionCounts.Evictions - evictionsBefore})");

                // Now test the negative case: when EvictableDb is pinned (unevictable) so FreeRetryRoomBytes <= leftOutNeed,
                // ShouldRecoverUnchanged returns false and reload keeps LeftOutDb unchanged without looping!
                second.Forget(c2);
                await second.Store.Idle();
                // Re-save LeftOutDb with LeftOut = 1 and re-load EvictableDb pinned so room is unevictable.
                var cSeed = Guid.NewGuid().ToString();
                second.IndexForChecks(cSeed, scope).Put(BuildRichSqlUnit(second.Budget, second.Pool, "LeftOutDb", "leftout", tables: 5, columnsPerTable: 2, syncLeft.ToBytes(), second.Store.ReadNumber(), leftOut: 1, neededBytes: leftOutNeed));
                await second.Store.Idle();
                second.Forget(cSeed);
                await second.Store.Idle();

                var pinnedEvict = otherIdx.GetAndPin("EvictableDb");
                try
                {
                    // Take more filler so even without eviction room is below leftOutNeed.
                    var extra2 = Math.Max(0, second.Budget.Free - second.Limits.NamesReserveBytes);
                    if (extra2 > 0) second.Budget.TryTake(extra2);
                    try
                    {
                        var savedAgain = second.Store.Find(scope, IndexUnitKind.Database, "LeftOutDb")!;
                        check(!second.ShouldRecoverUnchanged(savedAgain.Summary, 0),
                            $"T-4.7: admission rule refuses LeftOutDb re-read when room is unevictable (room={second.FreeRetryRoomBytes(second.Limits.NamesReserveBytes)})");
                        outcomes.Clear();
                        wholeReads = 0;
                        var c3 = Guid.NewGuid().ToString();
                        await second.IndexAsync(new(c3, Guid.NewGuid().ToString()), CancellationToken.None);
                        await second.Store.Idle();
                        check(outcomes.GetValueOrDefault("LeftOutDb") == "unchanged" && wholeReads == 0,
                            $"T-4.7: LeftOutDb stays unchanged without looping when unevictable room <= NeededBytes (outcome={outcomes.GetValueOrDefault("LeftOutDb")}, reads={wholeReads})");

                        // ResourceSet left-out admission rule check:
                        check(!second.HasRoomForLeftOutResource(leftOutNeed),
                            "T-4.7: HasRoomForLeftOutResource returns false when room above NamesReserveBytes is unevictable");
                        second.Forget(c3);
                    }
                    finally
                    {
                        if (extra2 > 0) second.Budget.Release(extra2);
                    }
                }
                finally
                {
                    otherIdx.Unpin(pinnedEvict);
                }

                // Once EvictableDb is unpinned again (and reloaded whole so evictable bytes exist), HasRoomForLeftOutResource returns true!
                var reloadEvict2 = second.Store.Load(evictSaved, otherIdx, second.Limits, second.Pool, children: true);
                if (reloadEvict2.Value is not null) { reloadEvict2.Value.Sync = syncEvict.ToBytes(); otherIdx.Put(reloadEvict2.Value); }
                check(second.HasRoomForLeftOutResource(leftOutNeed),
                    $"T-4.7: HasRoomForLeftOutResource returns true when evictable tiers provide room above NamesReserveBytes (room={second.FreeRetryRoomBytes(second.Limits.NamesReserveBytes)})");
            }
            finally
            {
                second.Budget.Release(extraHold);
            }
            second.Forget(cOther);
            await second.Store.Idle();
            check(second.Budget.Used == 0, $"T-4.7: forgetting all connections leaves budget clean (used={second.Budget.Used})");
        }
    }

    // ---- 8. Adversarial R1 regression checks (#1, #3, #4, #7, #8/#15, #11, #13, #14, #16, #17) ----

    private static async Task ReviewRound1RegressionChecksAsync(Action<bool, string> check)
    {
        // R1-#1: LoadPartAsync(..., Children) on a Names-only (and stub-only) unit with definitions while budget.Free < NamesReserveBytes
        // MUST skip decoding Definitions completely and preserve Modules/Cut/LeftOut and BigQueryFacts without corruption.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (sync, print) = MakeSqlSync(401, "part-pressure");
            int origModules, origCut, origLeftOut;
            using (var first = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = first.ScopeOf(c1, host.Profile(c1))!;
                var unit = BuildRichSqlUnit(first.Budget, first.Pool, "DefDb", "defp", tables: 12, columnsPerTable: 4, sync.ToBytes(), first.Store.ReadNumber(), defRepeat: 8, leftOut: 1, neededBytes: 64 * 1024);
                origModules = unit.Modules;
                origCut = unit.Cut;
                origLeftOut = unit.LeftOut;
                first.IndexForChecks(c1, scope).Put(unit);
                await first.Store.Idle();
            }

            var limit = 512 * 1024L;
            using (var second = NewService(folder, host, new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
            {
                var c2 = Guid.NewGuid().ToString();
                var scope = second.ScopeOf(c2, host.Profile(c2))!;
                var idx = second.IndexForChecks(c2, scope);
                var saved = second.Store.Find(scope, IndexUnitKind.Database, "DefDb")!;
                // Load as stub-only, then push budget.Free strictly below NamesReserveBytes (leaving just enough for Names+Children, not Definitions).
                var stubLoad = second.Store.LoadStub(saved, idx);
                check(stubLoad.Value is not null, "T-4.R1-1: stub load succeeded");
                var stubUnit = stubLoad.Value!;
                stubUnit.Sync = sync.ToBytes();
                idx.Put(stubUnit);

                var hold = Math.Max(0, second.Budget.Free - second.Limits.NamesReserveBytes + 32 * 1024L);
                check(second.Budget.TryTake(hold), "T-4.R1-1: pushed budget.Free below NamesReserveBytes");
                try
                {
                    var outcome = await second.LoadPartAsync(c2, "DefDb", IndexLedgerTier.Names | IndexLedgerTier.Children, priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None);
                    check(outcome == PartLoadOutcome.Attached
                        && stubUnit.IsHot(IndexLedgerTier.Names) && stubUnit.IsHot(IndexLedgerTier.Children)
                        && !stubUnit.IsHot(IndexLedgerTier.Definitions) && stubUnit.Table.DefinitionsCold
                        && stubUnit.Modules == origModules && stubUnit.Cut == origCut && stubUnit.LeftOut == origLeftOut,
                        $"T-4.R1-1: Children part load under NamesReserve pressure preserves Modules/Cut/LeftOut (outcome={outcome}, hot={stubUnit.HotTiers}, mods={stubUnit.Modules}/{origModules}, cut={stubUnit.Cut}/{origCut}, leftOut={stubUnit.LeftOut}/{origLeftOut})");
                }
                finally
                {
                    second.Budget.Release(hold);
                }
                second.Forget(c2);
                await second.Store.Idle();
                check(second.Budget.Used == 0, $"T-4.R1-1: clean release (used={second.Budget.Used})");
            }
        }

        // R1-#3: Waking a stub-only tables-only (0 definitions, has children) unit for Names alone must mark DefinitionsCold == false.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (sync, _) = MakeSqlSync(402, "no-defs");
            using (var first = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = first.ScopeOf(c1, host.Profile(c1))!;
                var noDefUnit = BuildRichSqlUnit(first.Budget, first.Pool, "NoDefDb", "nodef", tables: 4, columnsPerTable: 2, sync.ToBytes(), first.Store.ReadNumber(), includeProc: false);
                first.IndexForChecks(c1, scope).Put(noDefUnit);
                await first.Store.Idle();
            }

            using (var second = NewService(folder, host))
            {
                var c2 = Guid.NewGuid().ToString();
                var scope = second.ScopeOf(c2, host.Profile(c2))!;
                var idx = second.IndexForChecks(c2, scope);
                var saved = second.Store.Find(scope, IndexUnitKind.Database, "NoDefDb")!;
                var stubUnit = second.Store.LoadStub(saved, idx).Value!;
                stubUnit.Sync = sync.ToBytes();
                idx.Put(stubUnit);
                var outcome = await second.LoadPartAsync(c2, "NoDefDb", IndexLedgerTier.Names, priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None);
                check(outcome == PartLoadOutcome.Attached
                    && stubUnit.IsHot(IndexLedgerTier.Names) && !stubUnit.IsHot(IndexLedgerTier.Children)
                    && stubUnit.IsHot(IndexLedgerTier.Definitions) && !stubUnit.Table.DefinitionsCold,
                    $"T-4.R1-3: waking tables-only stub for Names keeps Definitions non-cold (outcome={outcome}, hot={stubUnit.HotTiers}, defsCold={stubUnit.Table.DefinitionsCold})");
                second.Forget(c2);
                await second.Store.Idle();
                check(second.Budget.Used == 0, $"T-4.R1-3: clean release (used={second.Budget.Used})");
            }
        }

        // R1-#4: Oversized / non-blob unit_names.block during FetchNamesBlocks queues DamageWork and refuses the unit.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var source = new BigQueryReloadChecks.Source();
            source.Add(Billing, "ds_corrupt", [.. Enumerable.Range(0, 60).Select(i => new BigQueryReloadChecks.Item("TABLE", $"t_{i:D3}", 1_700_000_000_000 + i, Columns: 2))]);
            source.Add("proj-disc", "ds_tail", [.. Enumerable.Range(0, 260).Select(i => new BigQueryReloadChecks.Item("TABLE", $"tail_{i:D3}", 1_700_000_000_000 + i, Columns: 2))]);
            long corruptEst;
            IndexStoreScope bqScope;
            using (var first = NewService(folder))
            {
                var id1 = Guid.NewGuid().ToString();
                await BuildBqAsync(first, source, id1, allProjects: true);
                await first.Store.Idle();
                bqScope = first.IndexOf(id1)!.Sink!.Scope;
                var saved = first.Store.Find(bqScope, IndexUnitKind.Dataset, Billing, "ds_corrupt")!;
                corruptEst = IndexUnitCodec.StartupNamesEstimate(saved.Summary);
            }

            // Corrupt unit_names.block directly in SQLite to a non-blob string so Blob(...) returns null in FetchNamesBlocks.
            var dbPath = Directory.GetFiles(folder.Path, "*.db").First();
            using (var conn = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = dbPath, Pooling = false }.ToString()))
            {
                conn.Open();
                using var cmd = conn.CreateCommand();
                cmd.CommandText = "UPDATE unit_names SET block = 'corrupt-text-not-a-blob'";
                cmd.ExecuteNonQuery();
            }

            var limit = corruptEst * 3 + 4096;
            using (var second = NewService(folder, limits: new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
            {
                var listed = second.Store.List(bqScope, out _, out var overCap, CancellationToken.None, tiered: true);
                using var hold = IndexStore.Holding(listed);
                check(overCap && listed.Count == 2, $"T-4.R1-4: listed over-cap scope (overCap={overCap}, count={listed.Count})");
                var (_, damaged) = second.Store.FetchNamesBlocks(listed, CancellationToken.None);
                await second.Store.Idle();
                // DamageWork must have converted the damaged rows into hint rows (no live generation).
                var afterFind = second.Store.Find(bqScope, IndexUnitKind.Dataset, Billing, "ds_corrupt");
                check(damaged.Count == listed.Count && afterFind is null,
                    $"T-4.R1-4: FetchNamesBlocks reports damaged rows and queues DamageWork (damaged={damaged.Count}/{listed.Count}, afterFindNull={afterFind is null})");
            }
        }

        // R1-#11 & R1-#13 & R1-#16: IndexBuildLease keepFree floor enforcement on reservation, immediate reservation release
        // in HandOffReadAlone(), and OutgrownToken cancellation on self-outgrow.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 4 * 1024 * 1024, NamesReserveBytes = 1024 * 1024 };
            var budget = new IndexBudget(limits.MemoryBytes);
            var pool = new StringPool(budget);
            var queue = new IndexAdmissionQueue(budget);
            var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0, admission: queue);

            // R1-#11: Take filler so budget.Free is strictly BELOW highFloor (1 MiB) while still above HeldBack + 128 KiB,
            // so EnterReadAloneAsync reserves 128 KiB, yet budget.Free + res.Remaining < highFloor!
            var highFloor = 1024 * 1024L;
            var filler = limits.MemoryBytes - highFloor + 64 * 1024L;
            check(budget.TryTake(filler), "T-4.R1-11: took filler");
            var existingText = pool.TryAcquire("already_pooled_string", keepFree: 0, out _);
            check(existingText is not null, "T-4.R1-11: pre-seeded pooled string");
            try
            {
                using (var raLease = await coord.EnterReadAloneAsync(0, CancellationToken.None, reserveBytes: 128 * 1024L, reserveTimeout: TimeSpan.FromSeconds(1)))
                {
                    check(raLease.ReservedRemaining > 0, $"T-4.R1-11: read-alone acquired reservation ({raLease.ReservedRemaining})");
                    var chargeRefused = !raLease.TryChargeBudget(32 * 1024L, extraKeepFree: highFloor);
                    var newTextRefused = !raLease.TryAcquireText(pool, new string('x', 8192), extraKeepFree: highFloor, out var gotNew, out _);
                    var existingAllowed = raLease.TryAcquireText(pool, "already_pooled_string", extraKeepFree: highFloor, out var gotExisting, out var tookExisting);
                    if (gotExisting is not null) pool.Release([gotExisting]);
                    if (gotNew is not null) pool.Release([gotNew]);
                    check(chargeRefused && newTextRefused && existingAllowed && tookExisting == 0,
                        $"T-4.R1-11: ReadAlone reservation respects higher keepFree floor while allowing already-pooled strings (chargeRefused={chargeRefused}, newTextRefused={newTextRefused}, existingAllowed={existingAllowed}, tookExisting={tookExisting})");

                    // R1-#13: HandOffReadAlone() must release unused reservation immediately BEFORE the returned callback runs!
                    var resBeforeHandOff = raLease.ReservedRemaining;
                    var usedBeforeHandOff = budget.Used;
                    var finishWrite = raLease.HandOffReadAlone();
                    var resAfterHandOff = raLease.ReservedRemaining;
                    var usedAfterHandOff = budget.Used;
                    check(resBeforeHandOff > 0 && resAfterHandOff == 0 && usedAfterHandOff == usedBeforeHandOff - resBeforeHandOff && coord.ReadAloneActive,
                        $"T-4.R1-13: HandOffReadAlone releases unused reservation immediately while keeping slot until write finishes (resBefore={resBeforeHandOff}, resAfter={resAfterHandOff}, deltaUsed={usedBeforeHandOff - usedAfterHandOff}, active={coord.ReadAloneActive})");
                    finishWrite();
                    check(!coord.ReadAloneActive, "T-4.R1-13: write callback releases read-alone slot");
                }
            }
            finally
            {
                if (existingText is not null) pool.Release([existingText]);
                budget.Release(filler);
            }

            // R1-#16: Self-outgrow cancels OutgrownToken immediately for sibling workers.
            using (var selfLease = await coord.EnterNormalAsync(0, CancellationToken.None))
            {
                var huge = limits.Shares.NetBuildAllowance + 4096;
                var threwOutgrown = false;
                try { selfLease.TryChargeBudget(huge, extraKeepFree: 0, allowOutgrow: true); }
                catch (BuildOutgrownException) { threwOutgrown = true; }
                check(threwOutgrown && selfLease.Outgrown && selfLease.OutgrownToken.IsCancellationRequested,
                    $"T-4.R1-16: TryGrowNormal self-outgrow cancels OutgrownToken immediately (threw={threwOutgrown}, outgrown={selfLease.Outgrown}, cancelled={selfLease.OutgrownToken.IsCancellationRequested})");
            }
            using (var abandonLease = await coord.EnterNormalAsync(0, CancellationToken.None))
            {
                coord.AbandonSelf(abandonLease);
                check(abandonLease.Outgrown && abandonLease.OutgrownToken.IsCancellationRequested,
                    $"T-4.R1-16: AbandonSelf cancels OutgrownToken immediately (outgrown={abandonLease.Outgrown}, cancelled={abandonLease.OutgrownToken.IsCancellationRequested})");
            }
            check(budget.Used == 0, $"T-4.R1-11/13/16: clean budget (used={budget.Used})");
        }

        // R1-#14 & R1-#8/#15: Unchanged SQL Server tiered reload marks unit used in unit_use, and case-mismatched priority DB
        // ("db_active" vs "DB_ACTIVE") is prioritized and stamped newest on over-cap startup.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (syncAct, printAct) = MakeSqlSync(403, "active-case");
            var (syncOld, printOld) = MakeSqlSync(404, "old-case");
            long unitEst;
            DateTime usedBefore;
            using (var first = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = first.ScopeOf(c1, host.Profile(c1))!;
                var idx = first.IndexForChecks(c1, scope);
                idx.Put(BuildRichSqlUnit(first.Budget, first.Pool, "DB_ACTIVE", "act", tables: 80, columnsPerTable: 2, syncAct.ToBytes(), first.Store.ReadNumber()));
                idx.Put(BuildRichSqlUnit(first.Budget, first.Pool, "DB_OLD", "old", tables: 80, columnsPerTable: 2, syncOld.ToBytes(), first.Store.ReadNumber()));
                await first.Store.Idle();
                var savedAct = first.Store.Find(scope, IndexUnitKind.Database, "DB_ACTIVE")!;
                unitEst = IndexUnitCodec.StartupNamesEstimate(savedAct.Summary);
                usedBefore = savedAct.UsedAt;
            }

            // Advance wall-clock tick slightly so unit_use update is observable (SQLite stores UTC ticks).
            await Task.Delay(25);
            // Case-mismatched priority name ("db_active" for canonical "DB_ACTIVE") + over-cap limit fitting 1 unit.
            var limit = unitEst * 3 + 4096;
            host.Priority = ["db_active"];
            using (var second = NewService(folder, host, new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
            {
                var c2 = Guid.NewGuid().ToString();
                var scope = second.ScopeOf(c2, host.Profile(c2))!;
                second.SqlListDatabasesForChecks = (_, _) => Task.FromResult<List<string>>(["DB_OLD", "DB_ACTIVE"]);
                second.SqlFingerprintForChecks = (db, _) => Task.FromResult<SqlFingerprint?>(db == "DB_ACTIVE" ? printAct : printOld);
                second.SqlDatabaseReaderForChecks = (_, _, _, _, _, _) => Task.FromResult<DatabaseIndex?>(null);

                await second.IndexAsync(new(c2, Guid.NewGuid().ToString()), CancellationToken.None);
                second.Store.FlushUses();
                await second.Store.Idle();

                var actUnit = second.IndexOf(c2)?.Get("DB_ACTIVE");
                var oldUnit = second.IndexOf(c2)?.Get("DB_OLD");
                var afterAct = second.Store.Find(scope, IndexUnitKind.Database, "DB_ACTIVE")!;
                var afterOld = second.Store.Find(scope, IndexUnitKind.Database, "DB_OLD")!;
                check(actUnit is { StubOnly: false } && actUnit.IsHot(IndexLedgerTier.Names)
                    && oldUnit is { StubOnly: true }
                    && afterAct.UsedAt > usedBefore && afterOld.UsedAt > usedBefore,
                    $"T-4.R1-8/14/15: case-mismatched priority DB loads hot, tail stays stub, and both unchanged tiered reloads mark unit_use (actHot={actUnit?.HotTiers}, oldStub={oldUnit?.StubOnly}, actUsedAdvanced={afterAct.UsedAt > usedBefore}, oldUsedAdvanced={afterOld.UsedAt > usedBefore})");
                second.Forget(c2);
                await second.Store.Idle();
                check(second.Budget.Used == 0, $"T-4.R1-8/14/15: clean budget (used={second.Budget.Used})");
            }
        }

        // R1-#17: ResourceSet left-out definitions records NeededBytes and HasRoomForLeftOutResource refuses re-read when
        // FreeRetryRoomBytes(NamesReserveBytes) <= set.NeededBytes.
        {
            var limit = 512 * 1024L;
            var limits = new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare };
            using var folder = new BigQueryReloadChecks.Folder();
            using var service = NewService(folder, limits: limits);
            // Fill budget so free is strictly below NamesReserveBytes.
            var hold = Math.Max(0, service.Budget.Free - limits.NamesReserveBytes + 16 * 1024L);
            check(service.Budget.TryTake(hold), "T-4.R1-17: took filler below NamesReserveBytes");
            try
            {
                var builder = new ObjectTable.Builder();
                builder.Text("sys");
                builder.Text("sp_big");
                var defText = DefinitionText.Hold(new string('D', 20_000));
                builder.Text(defText);
                var idx0 = builder.Add("procedure", "Stored Procedures", null, "sys", "sp_big", null, false);
                builder.SetDefinition(idx0, defText, false);
                var table = builder.Build();
                var key = new ResourceKey("16.0.1000", 3, 1, null, 42, true);
                var set = await service.AcquireResourceAsync(key, _ => Task.FromResult(table), skipSaved: true, token: CancellationToken.None);
                check(set.LeftOut == 1 && set.NeededBytes > 0 && !service.HasRoomForLeftOutResource(set.Bytes, set.NeededBytes),
                    $"T-4.R1-17: ResourceSet records NeededBytes and refuses immediate retry when room <= NeededBytes (leftOut={set.LeftOut}, needed={set.NeededBytes})");
                service.Resources.Release(set);
            }
            finally
            {
                service.Budget.Release(hold);
            }
        }
    }

    // ---- 9. Adversarial R2 regression checks (#2, #3, #4, #7, #10) ----

    private static async Task ReviewRound2RegressionChecksAsync(Action<bool, string> check)
    {
        // R2-#7: TryGrowNormal sibling-outgrow followed by self-outgrow in one call must NEVER overwrite drained normalWaiters with null.
        {
            var limits = new ObjectIndexLimits { MemoryBytes = 8 * 1024 * 1024, NamesReserveBytes = 2 * 1024 * 1024 };
            var budget = new IndexBudget(limits.MemoryBytes);
            var queue = new IndexAdmissionQueue(budget);
            var coord = new IndexBuildCoordinator(budget, limits, () => 0, () => 0, admission: queue);
            var net = limits.Shares.NetBuildAllowance;

            var leaseA = await coord.EnterNormalAsync(0, CancellationToken.None);
            var leaseB = await coord.EnterNormalAsync(0, CancellationToken.None);
            try
            {
                check(leaseA.TryChargeBudget(net * 40 / 100), "T-4.R2-7: reader A took 40% of allowance");
                check(leaseB.TryChargeBudget(net * 35 / 100), "T-4.R2-7: reader B took 35% of allowance");

                // Reader C parks in normalWaiters because usedAllowance (75%) + reserveBytes (30%) >= 100%.
                using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                var taskC = coord.EnterNormalAsync(0, cts.Token, reserveBytes: net * 30 / 100, reserveTimeout: TimeSpan.FromSeconds(2));
                await Task.Delay(30);
                check(!taskC.IsCompleted, "T-4.R2-7: reader C is waiting in normalWaiters");

                // Reader B asks for +70%: iter 1 abandons A (draining C into wake), iter 2 abandons B itself (must preserve wake!).
                var threw = false;
                try { leaseB.TryChargeBudget(net * 70 / 100, allowOutgrow: true); }
                catch (BuildOutgrownException) { threw = true; }

                // Dispose A & B so budget bytes return, then C MUST wake cleanly without timing out!
                leaseA.Dispose();
                leaseB.Dispose();
                budget.Release(net * 40 / 100 + net * 35 / 100);
                using var leaseC = await taskC.WaitAsync(TimeSpan.FromSeconds(2));
                check(threw && leaseC is not null && !leaseC.Outgrown,
                    $"T-4.R2-7: queued normalWaiter wakes cleanly after sibling-outgrow + self-outgrow (threw={threw})");
            }
            finally
            {
                leaseA.Dispose();
                leaseB.Dispose();
            }
            check(budget.Used == 0, $"T-4.R2-7: clean budget (used={budget.Used})");
        }

        // R2-#2: Rebuilding when all databases are already held skips PrepareSqlStartupPlanAsync (0 StartupReservedBytes pinned during rebuild).
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (sync1, print1) = MakeSqlSync(501, "held-rebuild");
            using (var service = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = service.ScopeOf(c1, host.Profile(c1))!;
                var idx = service.IndexForChecks(c1, scope);
                idx.Put(BuildRichSqlUnit(service.Budget, service.Pool, "HeldDb", "held", tables: 20, columnsPerTable: 2, sync1.ToBytes(), service.Store.ReadNumber()));
                await service.Store.Idle();

                long reservedDuringRebuild = -1;
                service.SqlListDatabasesForChecks = (_, _) => Task.FromResult<List<string>>(["HeldDb"]);
                service.SqlFingerprintForChecks = (_, _) => Task.FromResult<SqlFingerprint?>(print1);
                service.SqlDatabaseReaderForChecks = (_, db, _, _, reader, _) =>
                {
                    reservedDuringRebuild = service.NamesCap.StartupReservedBytes;
                    return Task.FromResult<DatabaseIndex?>(BuildRichSqlUnit(service.Budget, service.Pool, db, "held2", tables: 20, columnsPerTable: 2, sync1.ToBytes(), reader.Number));
                };
                await service.IndexAsync(new(c1, Guid.NewGuid().ToString()), CancellationToken.None);
                await service.Store.Idle();
                check(reservedDuringRebuild == 0,
                    $"T-4.R2-2: full rebuild over already-held DB pins 0 StartupReservedBytes (reserved={reservedDuringRebuild})");
                service.Forget(c1);
                await service.Store.Idle();
                check(service.Budget.Used == 0, $"T-4.R2-2: clean budget (used={service.Budget.Used})");
            }
        }

        // R2-#3: FromStub SQL Server unit woken via LoadPartAsync(Definitions) (children:false) then LoadPartAsync(Children)
        // restores full Modules/Cut/LeftOut including computed-column child definitions without rejecting Attach(Children).
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (sync, _) = MakeSqlSync(502, "stub-def-child");
            int origModules, origCut, origLeftOut;
            using (var first = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = first.ScopeOf(c1, host.Profile(c1))!;
                // 1 table with 3 computed columns having definitions + LeftOut = 2 (> CountsFor(namesCount=1) = 1!).
                var b = new ObjectTable.Builder();
                b.Text("dbo");
                b.Text("t_comp");
                var tAt = b.Add("table", "Tables", null, "dbo", "t_comp", null, false);
                for (var c = 0; c < 3; c++)
                {
                    var cname = $"cc_{c}";
                    b.Text(cname);
                    var cAt = b.Add("column", "Columns", null, null, cname, null, false);
                    b.Attach(cAt, tAt, false);
                    var expr = DefinitionText.Hold($"([a] + {c})");
                    b.Text(expr);
                    b.SetDefinition(cAt, expr, cut: false);
                }
                var tbl = b.Build();
                var copies = new object?[tbl.Texts.Count];
                for (var i = 0; i < copies.Length; i++)
                    if (tbl.Texts[i] is { } txt) copies[i] = first.Pool.TryAcquire(txt, 0, out _, force: true, namesTier: i < tbl.NameTextCount);
                var pooled = tbl.WithTexts(copies);
                var (ns, cs, ds) = pooled.ComputeTierStructuralBytes(null, pooled: true);
                first.Budget.Force(ns + cs + ds);
                var u = new DatabaseIndex("CompDb", pooled, ns + cs + ds, modules: 3, cut: 2, pooled: true)
                {
                    LeftOut = 2,
                    Sync = sync.ToBytes(),
                    Number = first.Store.ReadNumber(),
                    BuiltByNumber = first.Store.ReadNumber()
                };
                origModules = u.Modules;
                origCut = u.Cut;
                origLeftOut = u.LeftOut;
                first.IndexForChecks(c1, scope).Put(u);
                await first.Store.Idle();
            }

            using (var second = NewService(folder, host))
            {
                var c2 = Guid.NewGuid().ToString();
                var scope = second.ScopeOf(c2, host.Profile(c2))!;
                var idx = second.IndexForChecks(c2, scope);
                var saved = second.Store.Find(scope, IndexUnitKind.Database, "CompDb")!;
                var stubUnit = second.Store.LoadStub(saved, idx).Value!;
                stubUnit.Sync = sync.ToBytes();
                idx.Put(stubUnit);

                var defOutcome = await second.LoadPartAsync(c2, "CompDb", IndexLedgerTier.Definitions, priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None);
                var childOutcome = await second.LoadPartAsync(c2, "CompDb", IndexLedgerTier.Children, priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None);
                check(defOutcome == PartLoadOutcome.Attached && childOutcome == PartLoadOutcome.Attached
                    && stubUnit.FullyHot && stubUnit.Modules == origModules && stubUnit.Cut == origCut && stubUnit.LeftOut == origLeftOut,
                    $"T-4.R2-3: waking FromStub with Definitions then Children restores full counts (def={defOutcome}, child={childOutcome}, mods={stubUnit.Modules}/{origModules}, leftOut={stubUnit.LeftOut}/{origLeftOut})");

                // R3-#2: FromStub -> LoadPartAsync(Definitions) -> Evict(Names) -> LoadPartAsync(Names) also heals countsNeedChildren.
                var c3 = Guid.NewGuid().ToString();
                var idx3 = second.IndexForChecks(c3, scope);
                var stub3 = second.Store.LoadStub(saved, idx3).Value!;
                stub3.Sync = sync.ToBytes();
                idx3.Put(stub3);
                var def3 = await second.LoadPartAsync(c3, "CompDb", IndexLedgerTier.Definitions, priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None);
                idx3.Evict(stub3, IndexLedgerTier.Names);
                var names3 = await second.LoadPartAsync(c3, "CompDb", IndexLedgerTier.Names, priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None);
                check(def3 == PartLoadOutcome.Attached && names3 == PartLoadOutcome.Attached
                    && stub3.Modules == origModules && stub3.Cut == origCut && stub3.LeftOut == origLeftOut,
                    $"T-4.R3-2: Evict(Names) -> LoadPartAsync(Names) heals countsNeedChildren (def={def3}, names={names3}, mods={stub3.Modules}/{origModules}, leftOut={stub3.LeftOut}/{origLeftOut})");
                second.Forget(c2);
                second.Forget(c3);
                await second.Store.Idle();
                check(second.Budget.Used == 0, $"T-4.R2-3: clean budget (used={second.Budget.Used})");
            }
        }

        // R2-#4: Same-generation LoadPartAsync(Definitions) invokes onRoomDenied when decode drops definitions under pressure.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (sync, _) = MakeSqlSync(503, "room-denied");
            using (var first = NewService(folder, host))
            {
                var c1 = Guid.NewGuid().ToString();
                var scope = first.ScopeOf(c1, host.Profile(c1))!;
                // 40 procedures each with a distinct 240-char string (< PackedText.MinChars, so held as UTF-16 in StringPool ~22 KiB
                // while FileBytes / 2 estimate is tiny ~4 KiB -> admission grants ~4 KiB reservation, then Decode drops defs below NamesReserveBytes!).
                var b = new ObjectTable.Builder();
                b.Text("dbo");
                for (var p = 0; p < 40; p++)
                {
                    var pname = $"usp_cmp_{p:D2}";
                    b.Text(pname);
                    var pAt = b.Add("procedure", "Procedures", null, "dbo", pname, null, false);
                    var def = $"{p:D2}:" + new string((char)('A' + (p % 26)), 230);
                    b.Text(def);
                    b.SetDefinition(pAt, def, cut: false);
                }
                var tbl = b.Build();
                var copies = new object?[tbl.Texts.Count];
                for (var i = 0; i < copies.Length; i++)
                    if (tbl.Texts[i] is { } txt) copies[i] = first.Pool.TryAcquire(txt, 0, out _, force: true, namesTier: i < tbl.NameTextCount);
                var pooled = tbl.WithTexts(copies);
                var (ns, cs, ds) = pooled.ComputeTierStructuralBytes(null, pooled: true);
                first.Budget.Force(ns + cs + ds);
                var unit = new DatabaseIndex("CompressDb", pooled, ns + cs + ds, modules: 40, cut: 0, pooled: true)
                {
                    Sync = sync.ToBytes(),
                    Number = first.Store.ReadNumber(),
                    BuiltByNumber = first.Store.ReadNumber()
                };
                first.IndexForChecks(c1, scope).Put(unit);
                await first.Store.Idle();
            }

            var limit = 512 * 1024L;
            using (var second = NewService(folder, host, new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare }))
            {
                var c2 = Guid.NewGuid().ToString();
                var scope = second.ScopeOf(c2, host.Profile(c2))!;
                var idx = second.IndexForChecks(c2, scope);
                var saved = second.Store.Find(scope, IndexUnitKind.Database, "CompressDb")!;
                var namesUnit = second.Store.LoadNames(saved, idx, second.Limits, second.Pool).Value!;
                namesUnit.Sync = sync.ToBytes();
                idx.Put(namesUnit);

                var hold = Math.Max(0, second.Budget.Free - second.Limits.NamesReserveBytes + 16 * 1024L);
                check(second.Budget.TryTake(hold), "T-4.R2-4: pushed budget.Free below NamesReserveBytes");
                try
                {
                    var denied = false;
                    var outcome = await second.LoadPartAsync(c2, "CompressDb", IndexLedgerTier.Definitions,
                        priority: IndexAdmissionPriority.Interactive, token: CancellationToken.None, onRoomDenied: () => denied = true);
                    check(outcome == PartLoadOutcome.Partial && denied && !namesUnit.IsHot(IndexLedgerTier.Definitions),
                        $"T-4.R2-4: DecodeDroppedDefinitions invokes onRoomDenied (outcome={outcome}, denied={denied}, defsHot={namesUnit.IsHot(IndexLedgerTier.Definitions)})");
                }
                finally
                {
                    second.Budget.Release(hold);
                }
                second.Forget(c2);
                await second.Store.Idle();
                check(second.Budget.Used == 0, $"T-4.R2-4: clean budget (used={second.Budget.Used})");
            }
        }

        // R2-#10: ResourceCatalog.Share sums missingDefBytes + alreadyNeededBytes when a partially-left-out saved ResourceSet drops more definitions.
        {
            var limit = 512 * 1024L;
            var budget = new IndexBudget(limit);
            var pool = new StringPool(budget);
            var reserve = limit / 4;
            using var catalog = new ResourceCatalog(pool, () => reserve);
            var hold = Math.Max(0, budget.Free - reserve + 16 * 1024L);
            check(budget.TryTake(hold), "T-4.R2-10: pushed budget.Free below reserve");
            try
            {
                var b = new ObjectTable.Builder();
                b.Text("sys");
                b.Text("sp_extra");
                var defText = DefinitionText.Hold(new string('Q', 10_000));
                b.Text(defText);
                var p = b.Add("procedure", "Stored Procedures", null, "sys", "sp_extra", null, false);
                b.SetDefinition(p, defText, false);
                var table = b.Build();
                var key = new ResourceKey("16.0.1000", 3, 2, null, 99, true);
                var saved = new SavedResource(table, LeftOut: 1, NeededBytes: 12_345);
                var set = await catalog.AcquireSavedAsync(key, _ => Task.FromResult(saved), token: CancellationToken.None);
                var expected = 12_345L + StringPool.Cost(defText);
                check(set.LeftOut == 2 && set.NeededBytes == expected,
                    $"T-4.R2-10: ResourceCatalog sums missingDefBytes + alreadyNeededBytes (leftOut={set.LeftOut}, needed={set.NeededBytes}, expected={expected})");
                catalog.Release(set);
            }
            finally
            {
                budget.Release(hold);
            }
            check(budget.Used == 0, $"T-4.R2-10: clean budget (used={budget.Used})");
        }

        // R3-#1: ReadOnceInnerAsync recovery reservation clamps against FreeRetryRoomBytes(recoverKeepFree, creditUnit: null)
        // so pinned `held.Bytes` does not inflate `reserveWant` and `availRoom == 0` never stalls 5 s in admission.
        {
            using var folder = new BigQueryReloadChecks.Folder();
            var host = new FakeSqlHost();
            var (sync, _) = MakeSqlSync(504, "no-stall-recover");
            var limit = 1024 * 1024L;
            var limits = new ObjectIndexLimits { MemoryBytes = limit, NamesReserveBytes = limit / ObjectIndexLimits.NamesReserveShare };
            using var service = NewService(folder, host, limits);
            var c1 = Guid.NewGuid().ToString();
            var scope = service.ScopeOf(c1, host.Profile(c1))!;
            var idx = service.IndexForChecks(c1, scope);
            var heldUnit = BuildRichSqlUnit(service.Budget, service.Pool, "StallDb", "stall", tables: 40, columnsPerTable: 4, sync.ToBytes(), service.Store.ReadNumber(), leftOut: 1, neededBytes: 180 * 1024L);
            idx.Put(heldUnit);
            await service.Store.Idle();
            // Evict Children so heldUnit is Names-only (cold Children) with heldUnit.Bytes > 0.
            idx.Evict(heldUnit, IndexLedgerTier.Children);

            // Case A: availRoom (excluding pinned heldUnit) = 80 KiB, while recoverReserveBytes - heldUnit.Bytes = 160 KiB.
            // Without creditUnit: null clamping, admission would wait 5 s trying to reserve 120+ KiB when only 80 KiB exists!
            var wantFreeAboveReserve = 80 * 1024L;
            var holdA = Math.Max(0, service.Budget.Free - (limits.NamesReserveBytes + wantFreeAboveReserve));
            check(service.Budget.TryTake(holdA), "T-4.R3-1: positioned budget for partial availRoom");
            // An oversized reservation reaches the queue head's eviction pass before waiting for room.
            // Track that demand directly. A separate bound up to reader entry catches stalls before reaching the head.
            var evict = service.AdmissionQueue.Evict;
            long deficit = 0;
            service.AdmissionQueue.Evict = (need, keepFree, priority, token) =>
            {
                Interlocked.Add(ref deficit, need);
                return evict!(need, keepFree, priority, token);
            };
            try
            {
                long reservedInReader = -1;
                var admission = new Stopwatch();
                var admissionLimit = TimeSpan.FromMilliseconds(4500); // Below the five-second reservation timeout.
                service.SqlDatabaseReaderForChecks = (_, db, _, _, reader, _) =>
                {
                    admission.Stop();
                    reservedInReader = reader.LeaseForChecks?.ReservedRemaining ?? 0;
                    return Task.FromResult<DatabaseIndex?>(BuildRichSqlUnit(service.Budget, service.Pool, db, "stall2", tables: 4, columnsPerTable: 2, sync.ToBytes(), reader.Number));
                };
                admission.Start();
                var skipA = await service.ReadOnceForTestsAsync(c1, "StallDb", CancellationToken.None,
                    recoverReserveBytes: heldUnit.Bytes + 160 * 1024L, recoverKeepFree: limits.NamesReserveBytes);
                check(skipA is null && deficit == 0 && admission.Elapsed < admissionLimit && reservedInReader > 0 && reservedInReader <= wantFreeAboveReserve,
                    $"T-4.R3-1a: partial availRoom clamps reserveWant excluding pinned held without eviction demand or a reservation timeout (admission={admission.ElapsedMilliseconds} ms, deficit={deficit}, reserved={reservedInReader}, max={wantFreeAboveReserve})");

                // Case B: availRoom == 0 (budget.Free < NamesReserveBytes with no evictable tiers) skips reserving and completes immediately.
                var holdB = Math.Max(0, service.Budget.Free - limits.NamesReserveBytes + 16 * 1024L);
                check(service.Budget.TryTake(holdB), "T-4.R3-1: positioned budget for zero availRoom");
                try
                {
                    reservedInReader = -1;
                    admission.Restart();
                    var skipB = await service.ReadOnceForTestsAsync(c1, "StallDb", CancellationToken.None,
                        recoverReserveBytes: 200 * 1024L, recoverKeepFree: limits.NamesReserveBytes);
                    check(skipB is null && deficit == 0 && admission.Elapsed < admissionLimit && reservedInReader == 0,
                        $"T-4.R3-1b: zero availRoom skips recovery reservation without eviction demand or a reservation timeout (admission={admission.ElapsedMilliseconds} ms, deficit={deficit}, reserved={reservedInReader})");
                }
                finally
                {
                    service.Budget.Release(holdB);
                }
            }
            finally
            {
                service.AdmissionQueue.Evict = evict;
                service.Budget.Release(holdA);
            }
            service.Forget(c1);
            await service.Store.Idle();
            check(service.Budget.Used == 0, $"T-4.R3-1: clean budget (used={service.Budget.Used})");
        }
    }
}
