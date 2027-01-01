using System.Collections.Concurrent;
using Varia.Backend.Language;
using Varia.Backend.Protocol;
using Varia.Backend.Results;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

/// <summary>
/// Editor lookups while a part loads (docs/search-index.md, Editor lookups while a part loads):
/// slotless Lookup lane pinning, bounded cold-part waiting (coalescing, 1 distinct load per connection, 8 backend waiters,
/// timeout returning loading instead of partial, cancellation demoting load to background), jump with details never loading,
/// 2-part BigQuery list and 3-part SQL Server with details loading Children, SQL Server pre-pass outside binding.Serial and
/// document.Serial and before binding.Foreground, Close/Refresh/Reset/Suspend/ForgetConnection/MaxDocuments reclaim during
/// pre-pass, gap eviction without holding Serial/leases, diagnostics cold-DB reporting and active-only background loads,
/// stub DottedI collation before loading, and cross-database fuzzy FROM jump skipping cold Names.
/// </summary>
internal static class IndexEditorLookupChecks
{
    public const string Argument = "--index-editor-lookup-checks";
    private static readonly TimeSpan Wait = TimeSpan.FromSeconds(15);
    private static readonly string KeyBase64 = Convert.ToBase64String([.. Enumerable.Range(0, 32).Select(i => (byte)(i * 17 + 3))]);

    public static async Task RunAsync(Action<bool, string> check)
    {
        LaneAndValidationChecks(check);
        await BigQueryLookupWaitingChecksAsync(check);
        await SqlLookupWaitingAndCapsChecksAsync(check);
        await TsqlPrepassAndBrokerChecksAsync(check);
        await TsqlGapEvictionDiagnosticsCollationAndJumpChecksAsync(check);
        await Round1RegressionChecksAsync(check);
        await SynchronousStoreColdLoadOffloadChecksAsync(check);
        AmbiguousWildcardSchemaChecks(check);
    }

    // ---- 1. Lane pinning and requestId validation ----

    private static void LaneAndValidationChecks(Action<bool, string> check)
    {
        using var service = new SqlService(new ResultStore(16 << 20, 8 << 20));
        check(service.LaneOf("language.lookup") == RequestLane.Lookup
            && service.LaneOf("language.complete") == RequestLane.Lookup
            && service.LaneOf("language.hover") == RequestLane.Lookup,
            "T-3c: language.lookup, language.complete and language.hover run on the slotless Lookup lane");
        check(service.LaneOf("language.hydrate") == RequestLane.Metadata
            && service.LaneOf("language.diagnostics") == RequestLane.Metadata,
            "T-3c: language.hydrate and language.diagnostics stay on the Metadata lane");
        check(service.LaneOf("language.close") == RequestLane.Control
            && service.LaneOf("language.refresh") == RequestLane.Control
            && service.LaneOf("language.status") == RequestLane.Control,
            "T-3c: language control methods remain on the Control lane");

        var validUuid = Guid.NewGuid().ToString("D");
        EditorLookup.Validate(new LanguageLookupArgs(validUuid, [new([])], Wait: true, RequestId: validUuid));
        var badLookupReqId = false;
        try { EditorLookup.Validate(new LanguageLookupArgs(validUuid, [new([])], Wait: true, RequestId: "not-a-uuid")); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badLookupReqId = true; }
        check(badLookupReqId, "T-3c: EditorLookup.Validate rejects a non-UUID requestId");

        TsqlLanguageService.Validate(new LanguageRequest(validUuid, 1, "SELECT 1", new("sqlserver"), new(0, 0), RequestId: validUuid));
        var badLangReqId = false;
        try { TsqlLanguageService.Validate(new LanguageRequest(validUuid, 1, "SELECT 1", new("sqlserver"), new(0, 0), RequestId: "bad")); }
        catch (RequestException ex) when (ex.Code == "INVALID_PARAMS") { badLangReqId = true; }
        check(badLangReqId, "T-3c: TsqlLanguageService.Validate rejects a non-UUID requestId");
    }

    // ---- 2. BigQuery lookup waiting, 2-part details, jump with details, cold Names ----

    private static async Task BigQueryLookupWaitingChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3c-bq-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString("D");
            var scope = IndexStoreScope.BigQuery("t3c-bq@example.com")!;
            var conn = search.IndexForChecks(connId, scope);
            search.MarkReadyForChecks(connId, bigQuery: true);
            var dsHot = BuildBigQueryUnit(search, "billing-p", "ds_hot", "Orders", "Hot description");
            var dsCold = BuildBigQueryUnit(search, "billing-p", "ds_cold", "OrderEvents", "Cold description");
            var dsStub = BuildBigQueryUnit(search, "billing-p", "ds_stub", "Archive", "Stub description");
            conn.Put(dsHot);
            conn.Put(dsCold);
            conn.Put(dsStub);
            await search.Store.Idle();

            // Evict Children on dsCold; evict Children + Names on dsStub (stub-only).
            conn.Evict(dsCold, IndexLedgerTier.Children);
            conn.Evict(dsStub, IndexLedgerTier.Children);
            conn.Evict(dsStub, IndexLedgerTier.Names);
            check(!dsCold.IsHot(IndexLedgerTier.Children) && dsCold.IsHot(IndexLedgerTier.Names) && dsStub.StubOnly,
                "T-3c: test fixture starts with ds_cold Children cold and ds_stub Names+Children cold");

            // Jump with details: true NEVER loads or waits; answers hot descriptions and marks hits with cold Children partial.
            var loadStarts = 0;
            search.BeforePartLoadForChecks = (_, _, _, _) => { Interlocked.Increment(ref loadStarts); return Task.CompletedTask; };
            var jumpResult = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(connId, [new([], Prefix: "er", Mode: "jump", Details: true)], Wait: true),
                "billing-p", TimeSpan.FromSeconds(4), CancellationToken.None);
            check(loadStarts == 0, $"T-3c: jump with details never triggers a cold part load (loadStarts={loadStarts})");
            var jumpAns = jumpResult.Answers[0];
            check(jumpAns.State == "partial" && jumpAns.Items.Any(i => i.Name == "Orders" && i.Description == "Hot description"),
                $"T-3c: jump with details returns hot descriptions and marks state partial when cold hits exist (state={jumpAns.State})");

            // 2-part BigQuery list with details: true loads cold Children (non-waiting returns loading first, waiting waits and returns ready with description).
            var holdGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var loadEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.BeforePartLoadForChecks = async (_, _, _, ct) =>
            {
                Interlocked.Increment(ref loadStarts);
                loadEntered.TrySetResult();
                await holdGate.Task.WaitAsync(ct);
            };
            var nonWait2Part = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(connId, [new(["billing-p", "ds_cold"], Details: true)], Wait: false),
                "billing-p", TimeSpan.FromSeconds(4), CancellationToken.None);
            check(nonWait2Part.Answers[0].State == "loading",
                $"T-3c: non-waiting 2-part BigQuery list with details answers loading while Children load (state={nonWait2Part.Answers[0].State})");
            await loadEntered.Task.WaitAsync(Wait);

            // Waiting caller coalesces onto the in-flight load for ds_cold without starting a second load!
            var waiting2PartTask = search.LookupBigQueryAsync(
                new LanguageLookupArgs(connId, [new(["billing-p", "ds_cold"], Details: true)], Wait: true),
                "billing-p", TimeSpan.FromSeconds(4), CancellationToken.None);
            holdGate.TrySetResult();
            var waiting2Part = await waiting2PartTask.WaitAsync(Wait);
            check(loadStarts == 1 && waiting2Part.Answers[0].State == "ready"
                && waiting2Part.Answers[0].Items.Any(i => i.Name == "OrderEvents" && i.Description == "Cold description"),
                $"T-3c: waiting 2-part list coalesces onto in-flight load and returns hot description (loads={loadStarts}, state={waiting2Part.Answers[0].State})");

            // Stub-only dataset (cold Names): waiting 3-part lookup loads Names+Children and answers ready with object + columns.
            search.BeforePartLoadForChecks = null;
            var stubReady = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(connId, [new(["billing-p", "ds_stub", "Archive"], Details: true)], Wait: true),
                "billing-p", TimeSpan.FromSeconds(4), CancellationToken.None);
            check(stubReady.Answers[0].State == "ready" && stubReady.Answers[0].Object?.Detailed == true
                && stubReady.Answers[0].Items.Any(i => i.Name == "EventId"),
                $"T-3c: waiting lookup on stub-only BigQuery dataset loads Names+Children and returns columns (state={stubReady.Answers[0].State})");

            // Timeout answers loading, NEVER partial.
            conn.Evict(dsStub, IndexLedgerTier.Children);
            var slowGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var slowStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.BeforePartLoadForChecks = async (_, _, _, ct) => { slowStarted.TrySetResult(); await slowGate.Task.WaitAsync(ct); };
            var timedOut = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(connId, [new(["billing-p", "ds_stub", "Archive"], Details: true)], Wait: true),
                "billing-p", TimeSpan.FromMilliseconds(40), CancellationToken.None);
            check(timedOut.Answers[0].State == "loading" && timedOut.Answers[0].Object is { Detailed: false },
                $"T-3c: timed-out waiting lookup answers loading (never partial) while carrying names-only object (state={timedOut.Answers[0].State})");
            slowGate.TrySetResult();
            await WaitUntilAsync(() => dsStub.IsHot(IndexLedgerTier.Children) && !search.HasActiveColdLoadForChecks(connId), Wait);
            check(dsStub.IsHot(IndexLedgerTier.Children), "T-3c: demoted load finishes in background after waiter times out");

            // Unadmittable / disk-gone unit without room answers partial (not loading).
            var dsGone = BuildBigQueryUnit(search, "billing-p", "ds_gone", "MissingPart", "Gone");
            dsGone.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            conn.Put(dsGone);
            conn.Evict(dsGone, IndexLedgerTier.Children);
            search.BeforePartLoadForChecks = null;
            search.PredictDiskRoomForChecks = (_, _, _, _, _) => false;
            var partialAns = await search.LookupBigQueryAsync(
                new LanguageLookupArgs(connId, [new(["billing-p", "ds_gone", "MissingPart"], Details: true)], Wait: true),
                "billing-p", TimeSpan.FromSeconds(2), CancellationToken.None);
            check(partialAns.Answers[0].State == "partial",
                $"T-3c: unadmittable cold dataset answers partial, not loading (state={partialAns.Answers[0].State})");

            search.Forget(connId);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && search.Budget.Used == 0, Wait);
            check(search.Budget.Used == 0, $"T-3c: BigQuery lookup checks drain budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    // ---- 3. SQL Server 3-part details, per-connection 1-load cap, 8-waiter global cap, cancellation ----

    private static async Task SqlLookupWaitingAndCapsChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3c-sql-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            // 3-part SQL Server lookup with details on cold Children + per-connection 1-load cap + cancellation.
            var connA = Guid.NewGuid().ToString("D");
            var scopeA = IndexStoreScope.SqlServer("srv-a", "sa", ownDatabase: false)!;
            var idxA = search.IndexForChecks(connA, scopeA);
            search.MarkReadyForChecks(connA);
            var db1 = BuildSqlUnit(search, "DbOne", 1);
            var db2 = BuildSqlUnit(search, "DbTwo", 2);
            idxA.Put(db1);
            idxA.Put(db2);
            await search.Store.Idle();
            idxA.Evict(db1, IndexLedgerTier.Children);
            idxA.Evict(db2, IndexLedgerTier.Children);

            var gateA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var enteredA = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var loadsA = 0;
            search.BeforePartLoadForChecks = async (_, unitKey, _, ct) =>
            {
                if (unitKey == "DbOne")
                {
                    Interlocked.Increment(ref loadsA);
                    enteredA.TrySetResult();
                    await gateA.Task.WaitAsync(ct);
                }
            };

            // Waiter 1 starts DbOne load, Waiter 2 coalesces onto DbOne, Waiter 3 on DbTwo hits per-connection cap -> loading at once!
            using var cancelW1 = new CancellationTokenSource();
            var w1 = search.LookupSqlAsync(new LanguageLookupArgs(connA, [new(["DbOne", "dbo", "Orders"], Details: true)], Wait: true), TimeSpan.FromSeconds(5), cancelW1.Token);
            await enteredA.Task.WaitAsync(Wait);
            var w2 = search.LookupSqlAsync(new LanguageLookupArgs(connA, [new(["DbOne", "dbo", "Orders"], Details: true)], Wait: true), TimeSpan.FromSeconds(5), CancellationToken.None);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 2, Wait);

            var cappedDb2 = await search.LookupSqlAsync(new LanguageLookupArgs(connA, [new(["DbTwo", "dbo", "Orders"], Details: true)], Wait: true), TimeSpan.FromSeconds(5), CancellationToken.None);
            check(cappedDb2.Answers[0].State == "loading" && cappedDb2.Answers[0].Object is { Detailed: false },
                $"T-3c: 2nd distinct cold DB on same connection answers loading at once under 1-load-per-connection cap (state={cappedDb2.Answers[0].State})");

            // Cancelling W1 stops W1 promptly while W2 stays coalesced on the single load.
            cancelW1.Cancel();
            var w1Cancelled = false;
            try { await w1.WaitAsync(Wait); }
            catch (OperationCanceledException) { w1Cancelled = true; }
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 1, Wait);
            check(w1Cancelled && search.ActiveLookupWaiters == 1,
                $"T-3c: cancelled waiting lookup stops immediately and frees its waiter slot (activeWaiters={search.ActiveLookupWaiters})");

            gateA.TrySetResult();
            var w2Result = await w2.WaitAsync(Wait);
            check(loadsA == 1 && w2Result.Answers[0].State is "ready" or "partial" && w2Result.Answers[0].Object?.Detailed == true
                && w2Result.Answers[0].Items.Any(i => i.Kind == "column" && i.Name == "OrderId"),
                $"T-3c: coalesced SQL 3-part details lookup returns columns/keys from a single load (loads={loadsA}, state={w2Result.Answers[0].State})");
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && !search.HasActiveColdLoadForChecks(connA), Wait);

            // Global 8-waiter cap across 9 distinct connections.
            var connIds = Enumerable.Range(0, 9).Select(_ => Guid.NewGuid().ToString("D")).ToArray();
            for (var i = 0; i < connIds.Length; i++)
            {
                var idx = search.IndexForChecks(connIds[i], IndexStoreScope.SqlServer($"srv-cap-{i}", "sa", ownDatabase: false)!);
                search.MarkReadyForChecks(connIds[i]);
                var u = BuildSqlUnit(search, $"CapDb{i}", 100 + i);
                idx.Put(u);
                await search.Store.Idle();
                idx.Evict(u, IndexLedgerTier.Children);
            }
            var capGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var capEntered = 0;
            search.BeforePartLoadForChecks = async (_, _, _, ct) =>
            {
                Interlocked.Increment(ref capEntered);
                await capGate.Task.WaitAsync(ct);
            };
            var eightWaiters = Enumerable.Range(0, 8)
                .Select(i => search.LookupSqlAsync(new LanguageLookupArgs(connIds[i], [new([$"CapDb{i}", "dbo", "Orders"], Details: true)], Wait: true), TimeSpan.FromSeconds(5), CancellationToken.None))
                .ToArray();
            await WaitUntilAsync(() => search.ActiveLookupWaiters == ObjectSearchService.MaxBackendWaiters && Volatile.Read(ref capEntered) == 8, Wait);
            var ninth = await search.LookupSqlAsync(new LanguageLookupArgs(connIds[8], [new(["CapDb8", "dbo", "Orders"], Details: true)], Wait: true), TimeSpan.FromSeconds(5), CancellationToken.None);
            check(ninth.Answers[0].State == "loading" && search.ActiveLookupWaiters == ObjectSearchService.MaxBackendWaiters,
                $"T-3c: 9th waiting lookup across backend answers loading immediately under 8-waiter cap (state={ninth.Answers[0].State}, active={search.ActiveLookupWaiters})");
            capGate.TrySetResult();
            var eightResults = await Task.WhenAll(eightWaiters).WaitAsync(Wait);
            check(eightResults.All(r => r.Answers[0].State is "ready" or "partial" && r.Answers[0].Object?.Detailed == true),
                "T-3c: all 8 admitted global waiters complete with detailed columns");
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && connIds.All(c => !search.HasActiveColdLoadForChecks(c)), Wait);

            search.Forget(connA);
            foreach (var c in connIds) search.Forget(c);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && search.Budget.Used == 0, Wait);
            check(search.Budget.Used == 0, $"T-3c: SQL lookup & cap checks drain budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    // ---- 4. TsqlLanguageService + LanguageServiceBroker pre-pass outside Serial/Foreground ----

    private static async Task TsqlPrepassAndBrokerChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3c-broker-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString("D");
            var idx = search.IndexForChecks(connId, IndexStoreScope.SqlServer("srv-broker", "sa", ownDatabase: false)!);
            search.MarkReadyForChecks(connId);
            var dbA = BuildSqlUnit(search, "DbA", 10);
            var dbB = BuildSqlUnit(search, "DbB", 11);
            idx.Put(dbA);
            idx.Put(dbB);
            await search.Store.Idle();
            idx.Evict(dbA, IndexLedgerTier.Children);
            idx.Evict(dbB, IndexLedgerTier.Children);

            // TouchedTiers distinguishes Names-only (object site) vs Names|Children (column site).
            var objParsed = TsqlScopeReader.ReadCompletion("SELECT * FROM DbA.dbo.", new(0, 22), "DbA");
            var objTiers = TsqlCompletionService.TouchedTiers(objParsed);
            var colParsed = TsqlScopeReader.ReadCompletion("SELECT o. FROM DbA.dbo.Orders o JOIN DbB.dbo.Orders b ON b.OrderId = o.OrderId", new(0, 9), "DbA");
            var colTiers = TsqlCompletionService.TouchedTiers(colParsed);
            check(objTiers.TryGetValue("DbA", out var objT) && objT == IndexLedgerTier.Names
                && colTiers.TryGetValue("DbA", out var colTA) && colTA == (IndexLedgerTier.Names | IndexLedgerTier.Children)
                && colTiers.TryGetValue("DbB", out var colTB) && colTB == (IndexLedgerTier.Names | IndexLedgerTier.Children),
                "T-3c: TouchedTiers requests Names for object sites and Names|Children for column/JOIN sites");

            // Multi-DB request counts as 1 waiter across both cold DBs.
            var multiGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var multiEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.BeforePartLoadForChecks = async (_, _, _, ct) => { multiEntered.TrySetResult(); await multiGate.Task.WaitAsync(ct); };
            using var provider = new TsqlLanguageService(
                indexLookup: search.Lookup,
                activeDatabase: ctx => ctx.Database,
                prepareLookup: search.PrepareSqlLanguageLookupAsync,
                queueBackgroundLoad: search.QueueColdUnitsNonBlocking,
                attachSequence: id => search.IndexChanges?.Sequence(id) ?? 0,
                hoverWaitBudget: () => TimeSpan.FromSeconds(5),
                completionWaitBudget: () => TimeSpan.FromMilliseconds(40));
            using var broker = new LanguageServiceBroker([provider]);

            var doc1 = Guid.NewGuid().ToString("D");
            var ctx = new LanguageContext("sqlserver", connId, "DbA");
            const string multiSql = "SELECT o.OrderId FROM DbA.dbo.Orders o JOIN DbB.dbo.Orders b ON b.OrderId = o.OrderId";
            var hoverTask = broker.HoverAsync(new LanguageRequest(doc1, 1, multiSql, ctx, new(0, multiSql.IndexOf("OrderId", StringComparison.Ordinal) + 2)), CancellationToken.None);
            await multiEntered.Task.WaitAsync(Wait);
            check(search.ActiveLookupWaiters == 1,
                $"T-3c: multi-DB cold hover counts as 1 waiter across all touched cold DBs (activeWaiters={search.ActiveLookupWaiters})");

            // Diagnostics on the SAME document runs and completes immediately while hover is waiting in pre-pass (outside Serial and Foreground)!
            var diagWhileHoverWaits = await broker.DiagnosticsAsync(new LanguageDiagnosticsRequest(doc1, 1, multiSql, ctx, Active: false), CancellationToken.None).WaitAsync(Wait);
            check(diagWhileHoverWaits.Version == 1 && diagWhileHoverWaits.ColdDatabases is { Count: 2 } && diagWhileHoverWaits.Items.Count == 0,
                $"T-3c: waiting hover pre-pass does not block or preempt DiagnosticsAsync on the same document (cold={diagWhileHoverWaits.ColdDatabases?.Count}, items={diagWhileHoverWaits.Items.Count})");

            multiGate.TrySetResult();
            var hoverRes = await hoverTask.WaitAsync(Wait);
            check(hoverRes is not null && hoverRes.Contents.Contains("OrderId", StringComparison.OrdinalIgnoreCase),
                "T-3c: waiting multi-DB hover completes with full column details once cold tiers attach");

            // CloseAsync, RefreshAsync, Reset, Suspend, ForgetConnectionAsync during pre-pass map to STALE or BUSY (never TIMEOUT).
            async Task<string?> CancelDuringPrepassAsync(Func<LanguageServiceBroker, string, Task> action, bool reuseExistingDoc = false)
            {
                idx.Evict(dbA, IndexLedgerTier.Children);
                var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                search.BeforePartLoadForChecks = async (_, _, _, ct) => { entered.TrySetResult(); await gate.Task.WaitAsync(ct); };
                var targetDoc = reuseExistingDoc ? doc1 : Guid.NewGuid().ToString("D");
                var ver = reuseExistingDoc ? 2 : 1;
                var pending = broker.HoverAsync(new LanguageRequest(targetDoc, ver, "SELECT o.OrderId FROM DbA.dbo.Orders o", ctx, new(0, 11)), CancellationToken.None);
                await entered.Task.WaitAsync(Wait);
                var actionTask = action(broker, targetDoc);
                string? code = null;
                try { await pending.WaitAsync(Wait); }
                catch (RequestException ex) { code = ex.Code; }
                gate.TrySetResult();
                await actionTask.WaitAsync(Wait);
                await WaitUntilAsync(() => dbA.IsHot(IndexLedgerTier.Children) && search.ActiveLookupWaiters == 0 && !search.HasActiveColdLoadForChecks(connId), Wait);
                return code;
            }

            var closeCode = await CancelDuringPrepassAsync((b, d) => b.CloseAsync(d, CancellationToken.None));
            var refreshCode = await CancelDuringPrepassAsync((b, d) => b.RefreshAsync(new LanguageRefreshRequest(d, 2, "SELECT o.OrderId FROM DbA.dbo.Orders o", ctx), CancellationToken.None), reuseExistingDoc: true);
            var resetCode = await CancelDuringPrepassAsync((b, _) => { b.Reset(); return Task.CompletedTask; });
            IDisposable? activeSuspension = null;
            string? suspendCode;
            try
            {
                suspendCode = await CancelDuringPrepassAsync((b, _) => { activeSuspension = b.Suspend(); return Task.CompletedTask; });
            }
            finally { activeSuspension?.Dispose(); }
            var forgetCode = await CancelDuringPrepassAsync((b, _) => b.ForgetConnectionAsync(connId));
            check(closeCode == "STALE" && refreshCode == "STALE" && resetCode == "STALE" && suspendCode == "BUSY" && forgetCode == "STALE",
                $"T-3c: pre-pass cancellations map to STALE/BUSY, never TIMEOUT (close={closeCode}, refresh={refreshCode}, reset={resetCode}, suspend={suspendCode}, forget={forgetCode})");

            // Document-limit reclaim (128 docs) treats a binding in Prepass as busy and never reclaims it.
            using var reclaimProvider = new PrepassHoldProvider();
            using var reclaimBroker = new LanguageServiceBroker([reclaimProvider]);
            var waitingDoc = Guid.NewGuid().ToString("D");
            var waitingReq = reclaimBroker.HoverAsync(new LanguageRequest(waitingDoc, 1, "SELECT 1", new("sqlserver"), new(0, 0)), CancellationToken.None);
            await reclaimProvider.PrepassEntered.Task.WaitAsync(Wait);
            // Open 127 idle docs (total = 128), then open 1 more -> must reclaim one of the 127 idle docs, NEVER waitingDoc!
            for (var i = 0; i < LanguageServiceBroker.MaxDocuments; i++)
                _ = await reclaimBroker.CompleteAsync(new LanguageRequest(Guid.NewGuid().ToString("D"), 1, "SELECT 1", new("sqlserver"), new(0, 0)), CancellationToken.None);
            check(!reclaimProvider.Closed.Contains(waitingDoc),
                "T-3c: MaxDocuments reclaim never reclaims a binding whose only request is waiting in Prepass");
            reclaimProvider.ReleasePrepass.TrySetResult();
            _ = await waitingReq.WaitAsync(Wait);

            // Completion wait budget (40 ms here, 300 ms default): answers from hot with IsIncomplete = true when cold load times out.
            idx.Evict(dbA, IndexLedgerTier.Children);
            var compGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var compEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.BeforePartLoadForChecks = async (_, _, _, ct) => { compEntered.TrySetResult(); await compGate.Task.WaitAsync(ct); };
            var compDoc = Guid.NewGuid().ToString("D");
            var timedOutComp = await broker.CompleteAsync(new LanguageRequest(compDoc, 1, "SELECT o. FROM DbA.dbo.Orders o", ctx, new(0, 9)), CancellationToken.None).WaitAsync(Wait);
            check(timedOutComp.IsIncomplete, "T-3c: completion past wait budget answers from hot with IsIncomplete = true");
            compGate.TrySetResult();
            await WaitUntilAsync(() => dbA.IsHot(IndexLedgerTier.Children) && !search.HasActiveColdLoadForChecks(connId), Wait);
            check(dbA.IsHot(IndexLedgerTier.Children), "T-3c: demoted completion cold load finishes in background");

            search.Forget(connId);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && search.Budget.Used == 0, Wait);
            check(search.Budget.Used == 0, $"T-3c: pre-pass & broker checks drain budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    // ---- 5. Gap eviction, diagnostics cold DBs (<= 16 + active-only), stub DottedI, cross-DB jump ----

    private static async Task TsqlGapEvictionDiagnosticsCollationAndJumpChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3c-diag-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            var notifier = new IndexChangedNotifier(_ => true);
            search.IndexChanges = notifier;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString("D");
            var idx = search.IndexForChecks(connId, IndexStoreScope.SqlServer("srv-diag", "sa", ownDatabase: false)!);
            search.MarkReadyForChecks(connId);

            // Gap eviction after pre-pass: evict right after pre-pass finishes, before Serial runs.
            var gapDb = BuildSqlUnit(search, "GapDb", 200);
            idx.Put(gapDb);
            idx.Put(BuildSqlUnitWithSynonym(search, "SourceDb", 201, "[GapDb].[dbo].[Orders]"));
            await search.Store.Idle();

            var queuedInGap = new ConcurrentQueue<Dictionary<string, IndexLedgerTier>>();
            using var gapService = new TsqlLanguageService(
                indexLookup: search.Lookup,
                activeDatabase: c => c.Database,
                prepareLookup: async (cid, tiers, budget, ct) =>
                {
                    var prepared = await search.PrepareSqlLanguageLookupAsync(cid, tiers, budget, ct);
                    // Simulate eviction in the microsecond gap between pre-pass and Serial!
                    idx.Evict(gapDb, IndexLedgerTier.Children);
                    return prepared;
                },
                queueBackgroundLoad: (_, tiers) => queuedInGap.Enqueue(new Dictionary<string, IndexLedgerTier>(tiers, StringComparer.Ordinal)));
            var gapCtx = new LanguageContext("sqlserver", connId, "GapDb");
            var gapComp = await gapService.CompleteAsync(new LanguageRequest(Guid.NewGuid().ToString("D"), 1, "SELECT o. FROM GapDb.dbo.Orders o", gapCtx, new(0, 9)), CancellationToken.None);
            check(gapComp.IsIncomplete && queuedInGap.TryDequeue(out var gapQueuedComp) && gapQueuedComp.TryGetValue("GapDb", out var qt) && qt.HasFlag(IndexLedgerTier.Children),
                "T-3c: gap-evicted completion answers IsIncomplete and queues non-blocking load outside Serial/leases");

            var viaSynonym = await gapService.CompleteAsync(new LanguageRequest(Guid.NewGuid().ToString("D"), 1,
                "SELECT s. FROM dbo.MySyn s", new("sqlserver", connId, "SourceDb"), new(0, 9)), CancellationToken.None);
            check(viaSynonym.IsIncomplete && queuedInGap.TryDequeue(out var target) && target.TryGetValue("GapDb", out var cold)
                && cold.HasFlag(IndexLedgerTier.Children), "a synonym queues cold target columns even when only its own database appeared in the SQL");

            var gapHover = await gapService.HoverAsync(new LanguageRequest(Guid.NewGuid().ToString("D"), 1, "SELECT o.OrderId FROM GapDb.dbo.Orders o", gapCtx, new(0, 11)), CancellationToken.None);
            check(gapHover is not null && gapHover.Contents.Contains("loading this database", StringComparison.OrdinalIgnoreCase) && queuedInGap.TryDequeue(out _),
                $"T-3c: gap-evicted hover answers loading text and queues non-blocking load outside Serial/leases (hover={gapHover?.Contents})");

            var synonymRequest = new LanguageRequest(Guid.NewGuid().ToString("D"), 1,
                "SELECT s.OrderId FROM dbo.MySyn s", new("sqlserver", connId, "SourceDb"), new(0, 11));
            var synonymHover = await gapService.HoverAsync(synonymRequest, CancellationToken.None);
            var queuedTarget = queuedInGap.TryDequeue(out var hoverTiers);
            check(queuedTarget && hoverTiers is { Count: 1 } && hoverTiers.TryGetValue("GapDb", out var hoverCold)
                && hoverCold == IndexLedgerTier.Children && synonymHover?.Contents == TsqlHoverService.FormatLoadingHover("GapDb"),
                "hovering a synonym column names and queues its cold target database without waiting");
            if (hoverTiers is not null)
            {
                using var loaded = await search.PrepareSqlLanguageLookupAsync(connId, hoverTiers, Wait, CancellationToken.None);
                using var warmService = new TsqlLanguageService(indexLookup: search.Lookup, activeDatabase: c => c.Database);
                var warmed = await warmService.HoverAsync(synonymRequest, CancellationToken.None);
                check(warmed is not null && warmed.Contents.Contains("OrderId") && warmed.Contents.Contains("GapDb"),
                    "hovering the synonym column again after its queued load shows the target column");
            }

            // Diagnostics: 20 cold DBs -> bounded ColdDatabases (16), ColdTruncated = true, ColdCount = 20, AttachSequence set, no false SQL208/SQL207;
            // active = false starts 0 loads; active = true queues cold loads outside Serial.
            var coldNames = Enumerable.Range(1, 20).Select(i => $"ColdDb{i:D2}").ToArray();
            var coldUnits = new List<DatabaseIndex>();
            foreach (var (name, i) in coldNames.Select((n, idx2) => (n, idx2)))
            {
                var u = BuildSqlUnit(search, name, 300 + i);
                idx.Put(u);
                coldUnits.Add(u);
            }
            await search.Store.Idle();
            foreach (var u in coldUnits)
            {
                idx.Evict(u, IndexLedgerTier.Children);
                idx.Evict(u, IndexLedgerTier.Names);
            }
            notifier.Attached(connId, ["WarmDb"], null);
            var expectedSeq = notifier.Sequence(connId);
            var diagQueued = new ConcurrentQueue<Dictionary<string, IndexLedgerTier>>();
            using var diagService = new TsqlLanguageService(
                indexLookup: search.Lookup,
                activeDatabase: c => c.Database,
                queueBackgroundLoad: (_, tiers) => diagQueued.Enqueue(new Dictionary<string, IndexLedgerTier>(tiers, StringComparer.Ordinal)),
                attachSequence: notifier.Sequence);
            var twentySql = string.Join(" UNION ALL ", coldNames.Select(n => $"SELECT OrderId FROM {n}.dbo.Orders"));
            var passiveDiag = await diagService.DiagnosticsAsync(new LanguageDiagnosticsRequest(Guid.NewGuid().ToString("D"), 1, twentySql, new("sqlserver", connId, "ColdDb01"), Active: false), CancellationToken.None);
            check(passiveDiag.Items.Count == 0 && passiveDiag.IsIncomplete
                && passiveDiag.ColdDatabases is { Count: 16 } && passiveDiag.ColdTruncated == true
                && passiveDiag.ColdCount == 20 && passiveDiag.AttachSequence == expectedSeq && diagQueued.IsEmpty,
                $"T-3c: passive diagnostics skips cold DBs without false errors, bounds ColdDatabases to 16/20, captures AttachSequence and starts 0 loads (items={passiveDiag.Items.Count}, cold={passiveDiag.ColdDatabases?.Count}, count={passiveDiag.ColdCount}, seq={passiveDiag.AttachSequence}, queued={diagQueued.Count})");

            var activeDiag = await diagService.DiagnosticsAsync(new LanguageDiagnosticsRequest(Guid.NewGuid().ToString("D"), 1, twentySql, new("sqlserver", connId, "ColdDb01"), Active: true), CancellationToken.None);
            var hadActiveBatch = diagQueued.TryDequeue(out var activeBatch);
            check(activeDiag.ColdCount == 20 && hadActiveBatch && activeBatch?.Count == 20,
                $"T-3c: active diagnostics queues cold DB loads outside Serial (queuedCount={activeBatch?.Count ?? 0})");

            // Stub DottedI collation flag works before any tier loads.
            var turkishUnit = BuildSqlUnit(search, "TurkishDb", 500, dottedI: true);
            idx.Put(turkishUnit);
            await search.Store.Idle();
            idx.Evict(turkishUnit, IndexLedgerTier.Children);
            idx.Evict(turkishUnit, IndexLedgerTier.Names);
            var snap = search.Lookup(connId)!;
            var stubDb = snap.Database("TurkishDb");
            check(stubDb.NamesCold && stubDb.ChildrenCold && stubDb.DottedI == true && stubDb.CaseSensitive == false,
                "T-3c: LookupDatabase exposes DottedI and CaseSensitive from the stub while Names and Children are cold");

            // Cross-database fuzzy FROM jump searches ONLY databases with hot Names, never loads cold DBs, and sets IsIncomplete = true.
            var hotJumpDb = BuildSqlUnit(search, "HotJumpDb", 600, tableName: "Shipments");
            idx.Put(hotJumpDb);
            var coldJumpDb = BuildSqlUnit(search, "ColdJumpDb", 601, tableName: "ShipmentsCold");
            idx.Put(coldJumpDb);
            await search.Store.Idle();
            idx.Evict(coldJumpDb, IndexLedgerTier.Children);
            idx.Evict(coldJumpDb, IndexLedgerTier.Names);
            var jumpLoadStarts = 0;
            search.BeforePartLoadForChecks = (_, _, _, _) => { Interlocked.Increment(ref jumpLoadStarts); return Task.CompletedTask; };
            var jumpSnap = search.Lookup(connId)!;
            var jumpParsed = TsqlScopeReader.ReadCompletion("SELECT * FROM Ship", new(0, 18), "GapDb");
            using (var jumpScope = jumpSnap.LeaseScope())
            {
                var jumpComp = TsqlCompletionService.Complete(jumpParsed, jumpSnap);
                check(jumpLoadStarts == 0 && jumpComp.IsIncomplete
                    && jumpComp.Items.Any(i => i.Label.Contains("Shipments", StringComparison.OrdinalIgnoreCase))
                    && !jumpComp.Items.Any(i => i.Label.Contains("ShipmentsCold", StringComparison.OrdinalIgnoreCase)),
                    $"T-3c: cross-DB fuzzy FROM jump searches only hot-Names DBs without loading and marks IsIncomplete (loads={jumpLoadStarts}, incomplete={jumpComp.IsIncomplete})");
            }

            notifier.Dispose();
            search.Forget(connId);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && search.Budget.Used == 0, Wait);
            check(search.Budget.Used == 0, $"T-3c: gap/diagnostics/collation/jump checks drain budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    // ---- 6. Adversarial Review Round 1 regression checks (#113) ----

    private static async Task Round1RegressionChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3c-r1-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.HoverWaitBudget = TimeSpan.FromSeconds(5);
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);
            var connId = Guid.NewGuid().ToString("D");
            var scope = IndexStoreScope.SqlServer("srv-r1", "sa", ownDatabase: false)!;
            var idx = search.IndexForChecks(connId, scope);
            search.MarkReadyForChecks(connId);

            var dbA = BuildSqlUnit(search, "DbA", 700, tableName: "Orders");
            var dbB = BuildSqlUnit(search, "DbB", 701, tableName: "Items");
            var dbUnmatched = BuildSqlUnit(search, "DbUnmatched", 702, tableName: "Zebra");
            var dbColdJump = BuildSqlUnit(search, "DbColdJump", 703, tableName: "OrdersCold");
            var dbGone = BuildSqlUnit(search, "DbGone", 705, tableName: "GoneTbl");
            idx.Put(dbA);
            idx.Put(dbB);
            idx.Put(dbUnmatched);
            idx.Put(dbColdJump);
            idx.Put(dbGone);
            await search.Store.Idle();

            using var tsql = new TsqlLanguageService(
                indexLookup: id => search.Lookup(id),
                prepareLookup: search.PrepareSqlLanguageLookupAsync,
                queueBackgroundLoad: search.QueueColdUnitsNonBlocking,
                hoverWaitBudget: () => search.HoverWaitBudget,
                completionWaitBudget: () => search.CompletionWaitBudget,
                clampWaitBudget: search.ClampWaitBudget);
            using var broker = new LanguageServiceBroker([tsql]);
            var ctx = new LanguageContext("sqlserver", connId, "DbA");

            // #1: Closing 130 brand-new docs while their first-ever Hover is in PrepassAsync closes TsqlLanguageService too (no 128-tab leak).
            var leakFailed = false;
            TaskCompletionSource? leakHold = null;
            TaskCompletionSource? leakEntered = null;
            using var leakTsql = new TsqlLanguageService(
                indexLookup: id => search.Lookup(id),
                prepareLookup: async (_, _, _, ct) =>
                {
                    leakEntered?.TrySetResult();
                    if (leakHold is { } gate) await gate.Task.WaitAsync(ct);
                    return new PreparedColdLookup(null, new HashSet<string>(StringComparer.Ordinal), new Dictionary<string, PartLoadOutcome>(StringComparer.Ordinal), false, false);
                });
            using var leakBroker = new LanguageServiceBroker([leakTsql]);
            for (var i = 0; i < 130; i++)
            {
                leakHold = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                leakEntered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                var d = Guid.NewGuid().ToString("D");
                var hover = leakBroker.HoverAsync(new LanguageRequest(d, 1, "SELECT o.OrderId FROM DbA.dbo.Orders o", ctx, new(0, 11)), CancellationToken.None);
                await leakEntered.Task.WaitAsync(Wait);
                var closeTask = leakBroker.CloseAsync(d, CancellationToken.None);
                try { await hover.WaitAsync(Wait); } catch (RequestException) { }
                leakHold.TrySetResult();
                await closeTask.WaitAsync(Wait);
            }
            leakHold = null;
            leakEntered = null;
            try
            {
                var doc131 = Guid.NewGuid().ToString("D");
                var after130 = await leakBroker.HoverAsync(new LanguageRequest(doc131, 1, "SELECT o.OrderId FROM DbA.dbo.Orders o", ctx, new(0, 11)), CancellationToken.None).WaitAsync(Wait);
                if (after130 is null) leakFailed = true;
                await leakBroker.CloseAsync(doc131, CancellationToken.None).WaitAsync(Wait);
            }
            catch (RequestException) { leakFailed = true; }
            check(!leakFailed, "T-3c R1 #1: closing 130 new docs during first PrepassAsync cleans up TsqlLanguageService without hitting MaxDocuments=128");

            // #2: CloseAsync / RefreshAsync racing right after PrepassAsync returns maps to STALE (never TIMEOUT).
            using var raceProvider = new PostPrepassRaceProvider();
            using var raceBroker = new LanguageServiceBroker([raceProvider]);
            var raceDoc = Guid.NewGuid().ToString("D");
            raceProvider.OnPrepassReturn = () => { _ = raceBroker.CloseAsync(raceDoc, CancellationToken.None); };
            string? raceCloseCode = null;
            try { await raceBroker.HoverAsync(new LanguageRequest(raceDoc, 1, "SELECT 1", new("sqlserver"), new(0, 0)), CancellationToken.None).WaitAsync(Wait); }
            catch (RequestException ex) { raceCloseCode = ex.Code; }
            check(raceCloseCode == "STALE", $"T-3c R1 #2: CloseAsync racing right after PrepassAsync maps to STALE (got {raceCloseCode})");

            // #3: Mixed batch (store-backed unit + DiskCopy.Gone unit) under tight budget completes without hold-and-wait deadlock.
            idx.Evict(dbA, IndexLedgerTier.Children);
            idx.Evict(dbGone, IndexLedgerTier.Children);
            dbGone.MarkDiskGone(IndexLeftOutCause.DiskSpace);
            var mixedPrepared = await search.PrepareColdUnitsAsync(
                connId,
                new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal)
                {
                    [dbA.Key] = IndexLedgerTier.Children,
                    [dbGone.Key] = IndexLedgerTier.Children
                },
                lookupReserveBytes: 256,
                lookupKeepFree: 0,
                waitBudget: TimeSpan.FromSeconds(5),
                CancellationToken.None).WaitAsync(Wait);
            using (mixedPrepared)
            {
                check(!mixedPrepared.TimedOut && dbA.IsHot(IndexLedgerTier.Children),
                    "T-3c R1 #3: mixed store-backed + DiskCopy.Gone cold batch releases batch reservation before fallback with no deadlock");
            }
            await search.Store.Idle();

            // #4: Active diagnostics on a stub-only DB (Names + Children cold) loads BOTH tiers in one cold load so single attach emits SQL207.
            idx.Evict(dbA, IndexLedgerTier.Children);
            idx.Evict(dbA, IndexLedgerTier.Names);
            var diagDoc = Guid.NewGuid().ToString("D");
            var pass1 = await tsql.DiagnosticsAsync(new LanguageDiagnosticsRequest(diagDoc, 1, "SELECT NoSuchCol FROM DbA.dbo.Orders", ctx, Active: true), CancellationToken.None).WaitAsync(Wait);
            await WaitUntilAsync(() => dbA.IsHot(IndexLedgerTier.Names) && dbA.IsHot(IndexLedgerTier.Children), Wait);
            var pass2 = await tsql.DiagnosticsAsync(new LanguageDiagnosticsRequest(diagDoc, 1, "SELECT NoSuchCol FROM DbA.dbo.Orders", ctx, Active: true), CancellationToken.None).WaitAsync(Wait);
            check(pass1.ColdDatabases is { Count: 1 } && dbA.IsHot(IndexLedgerTier.Names) && dbA.IsHot(IndexLedgerTier.Children)
                && pass2.Items.Any(item => item.Code == "SQL207"),
                "T-3c R1 #4: active diagnostics on stub-only DB queues Names|Children together so single attach brings both hot and emits SQL207");
            await tsql.CloseAsync(diagDoc, CancellationToken.None).WaitAsync(Wait);

            // #6 (tightened per R2 #8): PromoteToInteractive behind a busy Background head preempts the head and wins on partial release!
            var promoQueue = new IndexAdmissionQueue(new IndexBudget(1000));
            var promoBlocker1 = await promoQueue.ReserveAsync(400, 0, IndexAdmissionPriority.Interactive, TimeSpan.Zero, CancellationToken.None);
            var promoBlocker2 = await promoQueue.ReserveAsync(200, 0, IndexAdmissionPriority.Interactive, TimeSpan.Zero, CancellationToken.None);
            // 400 free: bgHead (needs 600) becomes head holding 400 partial bytes; bgPromoted (needs 500) queues behind it.
            var bgHead = promoQueue.Enqueue(600, 0, IndexAdmissionPriority.Background, TimeSpan.FromSeconds(5), CancellationToken.None);
            var bgPromoted = promoQueue.Enqueue(500, 0, IndexAdmissionPriority.Background, TimeSpan.FromSeconds(5), CancellationToken.None);
            bgPromoted.PromoteToInteractive();
            // Releasing only 200 bytes (600 total free) satisfies bgPromoted (Interactive, 500 bytes) ahead of bgHead (Background, 600 bytes)!
            promoBlocker2!.Dispose();
            using var promotedRes = await bgPromoted.Task.WaitAsync(Wait);
            check(promotedRes is not null && !bgHead.Task.IsCompleted,
                "T-3c R2 #8: promoted Background ticket preempts non-starved Background head and wins admission first");
            promotedRes?.Dispose();
            promoBlocker1!.Dispose();
            using var headRes = await bgHead.Task.WaitAsync(Wait);
            headRes?.Dispose();

            // R2 #6: TsqlHoverService qualified-column loading fallback is scoped to the matched source's DB (not global loadingDatabases).
            var scopedSnap = search.Lookup(connId)!;
            var hotMissingColCtx = TsqlScopeReader.ReadHover("SELECT h.NoSuchCol, c.NoSuchCol FROM DbA.dbo.Orders h JOIN DbB.dbo.Items c ON h.OrderId = c.OrderId", new(0, 12), "DbA");
            var coldMissingColCtx = TsqlScopeReader.ReadHover("SELECT h.NoSuchCol, c.NoSuchCol FROM DbA.dbo.Orders h JOIN DbB.dbo.Items c ON h.OrderId = c.OrderId", new(0, 25), "DbA");
            var loadingSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "DbB" };
            using (var scopedLease = scopedSnap.LeaseScope())
            {
                var hotHover = TsqlHoverService.Hover(hotMissingColCtx, scopedSnap, loadingSet);
                var coldHover = TsqlHoverService.Hover(coldMissingColCtx, scopedSnap, loadingSet);
                check(hotHover is null && coldHover is not null && coldHover.Contents.Contains("DbB", StringComparison.OrdinalIgnoreCase),
                    "T-3c R2 #6: TsqlHoverService returns null for missing column on hot DB even when another joined DB is loading");
            }

            // #8 & #12: Synonym reference in cold-Children DB does NOT record Children cold or mark IsIncomplete.
            var synUnit = BuildSqlUnitWithSynonym(search, "SynDb", 704);
            idx.Put(synUnit);
            await search.Store.Idle();
            idx.Evict(synUnit, IndexLedgerTier.Children);
            var synSnap = search.Lookup(connId)!;
            var synDiag = TsqlDiagnosticService.Analyze(
                new LanguageDiagnosticsRequest(Guid.NewGuid().ToString("D"), 1, "SELECT * FROM SynDb.dbo.MySyn", new("sqlserver", connId, "SynDb"), Active: true),
                synSnap,
                "SynDb",
                attachSequence: 1,
                out var synCold);
            check(!synDiag.IsIncomplete && synCold.Count == 0,
                $"T-3c R1 #12: synonym reference in cold-Children DB does not record Children cold or mark IsIncomplete (incomplete={synDiag.IsIncomplete}, cold={synCold.Count})");

            // #9: Cross-database fuzzy FROM jump never touches Recency or leases unmatched hot DBs or cold DBs.
            idx.Evict(dbColdJump, IndexLedgerTier.Children);
            idx.Evict(dbColdJump, IndexLedgerTier.Names);
            var unmatchedBefore = dbUnmatched.Recency.NamesStamp;
            var coldBefore = dbColdJump.Recency.NamesStamp;
            var jumpSnap = search.Lookup(connId)!;
            using (var jumpScope = jumpSnap.LeaseScope())
            {
                var jumpParsed = TsqlScopeReader.ReadCompletion("SELECT * FROM Item", new(0, 18), "DbA");
                var jumpRes = TsqlCompletionService.Complete(jumpParsed, jumpSnap);
                check(jumpRes.IsIncomplete
                    && jumpRes.Items.Any(i => i.Label.Contains("Items", StringComparison.OrdinalIgnoreCase))
                    && dbUnmatched.Recency.NamesStamp == unmatchedBefore
                    && dbColdJump.Recency.NamesStamp == coldBefore,
                    "T-3c R1 #9: cross-DB fuzzy FROM jump does not touch recency or lease unmatched/cold databases");
            }

            // #11: language.hover clamps wait budget to remainingDeadline minus DeadlineMargin (500 ms).
            idx.Evict(dbA, IndexLedgerTier.Children);
            var clampGate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            search.BeforePartLoadForChecks = async (_, _, _, ct) => await clampGate.Task.WaitAsync(ct);
            var sw = System.Diagnostics.Stopwatch.StartNew();
            var clampedHover = await broker.HoverAsync(
                new LanguageRequest(Guid.NewGuid().ToString("D"), 1, "SELECT o.OrderId FROM DbA.dbo.Orders o", ctx, new(0, 11)),
                CancellationToken.None,
                remainingDeadline: TimeSpan.FromMilliseconds(550)).WaitAsync(Wait);
            sw.Stop();
            clampGate.TrySetResult();
            search.BeforePartLoadForChecks = null;
            await WaitUntilAsync(() => dbA.IsHot(IndexLedgerTier.Children) && search.ActiveLookupWaiters == 0 && !search.HasActiveColdLoadForChecks(connId), Wait);
            check(sw.Elapsed < TimeSpan.FromSeconds(1) && clampedHover is not null && clampedHover.Contents.Contains("loading this database", StringComparison.OrdinalIgnoreCase),
                $"T-3c R1 #11: hover wait budget clamps to remainingDeadline - DeadlineMargin ({sw.ElapsedMilliseconds}ms, contents={clampedHover?.Contents})");

            search.Forget(connId);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && search.Budget.Used == 0, Wait);
            check(search.Budget.Used == 0, $"T-3c R1: regression checks drain budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    private sealed class PostPrepassRaceProvider : ILanguageServiceProvider
    {
        public Action? OnPrepassReturn;
        public string Id => "sqlserver";
        public LanguageProviderStatus Status() => new(Id, true, true, true, Refresh: true, Diagnostics: true);
        public Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token)
        {
            OnPrepassReturn?.Invoke();
            return Task.FromResult<IDisposable?>(null);
        }
        public Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token) => Task.FromResult(new LanguageCompletionResult([], false));
        public Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token) => Task.FromResult<LanguageHover?>(null);
        public Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token) => Task.FromResult(new LanguageDiagnosticResult(request.Version, []));
        public Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token) => Task.FromResult(new LanguageRefreshResult(true));
        public Task<LanguageCloseResult> CloseAsync(string documentId, CancellationToken token) => Task.FromResult(new LanguageCloseResult(true));
        public Task ForgetConnectionAsync(string connectionId) => Task.CompletedTask;
        public void Reset() { }
        public void Dispose() { }
    }

    private static DatabaseIndex BuildSqlUnitWithSynonym(ObjectSearchService search, string database, int number, string? target = null)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        b.Text("MySyn");
        b.Text("BaseTable");
        var synonym = b.Add("synonym", "Synonyms", null, "dbo", "MySyn", null, false);
        if (target is not null)
        {
            b.Details.IncludeSqlMetadata = true;
            b.Details.SetSynonymTarget(synonym, b.Details.AddType(b.Text("nvarchar"), -1, 231, 231, false, false), b.Text(target));
        }
        var tbl = b.Add("table", "Tables", null, "dbo", "BaseTable", null, false);
        var details = b.Details;
        var intTypeId = b.Text("int");
        var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
        b.Text("Id");
        var col = b.Add("column", "Columns", null, null, "Id", null, false);
        b.Attach(col, tbl, false);
        details.SetTyped(col, intType, 4, 10, 0, 1, TypedFlags.None);
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = search.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        search.Budget.Force(names + children + definitions);
        return new DatabaseIndex(database, pooled, names + children + definitions, modules: 0, cut: 0, pooled: true)
        {
            Number = number,
            CaseSensitive = false
        };
    }

    private sealed class PrepassHoldProvider : ILanguageServiceProvider
    {
        public readonly TaskCompletionSource PrepassEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource ReleasePrepass = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly ConcurrentBag<string> Closed = [];
        public string Id => "sqlserver";
        public LanguageProviderStatus Status() => new(Id, true, true, true, Refresh: true, Diagnostics: true);
        public async Task<IDisposable?> PrepassAsync(LanguageRequest request, LanguagePrepassKind kind, CancellationToken token)
        {
            if (kind == LanguagePrepassKind.Hover)
            {
                PrepassEntered.TrySetResult();
                await ReleasePrepass.Task.WaitAsync(token);
            }
            return null;
        }
        public Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token) => Task.FromResult(new LanguageCompletionResult([], false));
        public Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token) => Task.FromResult<LanguageHover?>(null);
        public Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token) => Task.FromResult(new LanguageDiagnosticResult(request.Version, []));
        public Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token) => Task.FromResult(new LanguageRefreshResult(true));
        public Task<LanguageCloseResult> CloseAsync(string documentId, CancellationToken token) { Closed.Add(documentId); return Task.FromResult(new LanguageCloseResult(true)); }
        public Task ForgetConnectionAsync(string connectionId) => Task.CompletedTask;
        public void Reset() { }
        public void Dispose() => ReleasePrepass.TrySetResult();
    }

    private static DatabaseIndex BuildBigQueryUnit(ObjectSearchService search, string project, string dataset, string tableName, string description)
    {
        var entries = new List<BigQueryEntry>
        {
            new("bqTable", "bqTables", null, tableName, 1_700_000_000_000L, null,
                Detail: new BigQueryDetail(null, 1_700_000_000_000L, null, [new("EventId", false, "INT64", false, null)], Description: description))
        };
        var unit = new BigQueryReader(search.Limits, search.Pool, null).Read(project, dataset, entries, children: true, definitions: true)!;
        unit.Number = search.Store.ReadNumber();
        return unit;
    }

    private static DatabaseIndex BuildSqlUnit(ObjectSearchService search, string database, int number, string tableName = "Orders", bool dottedI = false)
    {
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        b.Text(tableName);
        var tableAt = b.Add("table", "Tables", null, "dbo", tableName, null, false);
        var details = b.Details;
        var intTypeId = b.Text("int");
        var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
        b.Text("OrderId");
        b.Text("Amount");
        b.Text("PK_" + tableName);
        var c1 = b.Add("column", "Columns", null, null, "OrderId", null, false);
        b.Attach(c1, tableAt, false);
        details.SetTyped(c1, intType, 4, 10, 0, 1, TypedFlags.Identity);
        var c2 = b.Add("column", "Columns", null, null, "Amount", null, false);
        b.Attach(c2, tableAt, false);
        details.SetTyped(c2, intType, 4, 10, 0, 2, TypedFlags.Nullable);
        var pk = b.Add("key", "Keys", "primary", null, "PK_" + tableName, null, false);
        b.Attach(pk, tableAt, false);
        details.StartKey(pk, -1);
        details.AddKeyColumn(1, 0, KeyColumnFlags.None);
        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = search.Pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        search.Budget.Force(names + children + definitions);
        return new DatabaseIndex(database, pooled, names + children + definitions, modules: 0, cut: 0, pooled: true)
        {
            Number = number,
            CaseSensitive = false,
            DottedI = dottedI
        };
    }

    private static async Task SynchronousStoreColdLoadOffloadChecksAsync(Action<bool, string> check)
    {
        var dir = Path.Combine(Path.GetTempPath(), "varia-t3c-sync-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(dir);
        try
        {
            using var search = new ObjectSearchService(new FreshnessChecks.ProfileHost());
            search.EvictionEnabled = true;
            search.Store.Configure(new IndexStoreConfigureArgs("encrypted", Path.Combine(dir, IndexStoreLimits.FolderName), 64, KeyBase64));
            await search.Store.WaitAsync(CancellationToken.None);

            var connId = Guid.NewGuid().ToString("D");
            var scope = IndexStoreScope.SqlServer("srv-sync-offload", "sa", ownDatabase: false)!;
            var idx = search.IndexForChecks(connId, scope);
            search.MarkReadyForChecks(connId);
            var dbSync = BuildSqlUnit(search, "DbSync", 900);
            idx.Put(dbSync);
            await search.Store.Idle();

            // Production has BeforePartLoadForChecks == null; block synchronously inside Store.BlockOpening to verify
            // RunColdLoadBatchAsync is offloaded via Task.Run instead of blocking the requesting thread.
            search.BeforePartLoadForChecks = null;
            var needed = new Dictionary<string, IndexLedgerTier>(StringComparer.Ordinal) { ["DbSync"] = IndexLedgerTier.Children };

            TaskCompletionSource blockEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
            using var releaseBlock = new ManualResetEventSlim(false);
            var releaseHits = 0;
            var timeoutHits = 0;
            search.Store.BlockOpening = _ =>
            {
                blockEntered.TrySetResult();
                if (releaseBlock.Wait(TimeSpan.FromSeconds(30))) Interlocked.Increment(ref releaseHits);
                else Interlocked.Increment(ref timeoutHits);
            };

            try
            {
                // 1. Non-waiting path (waitBudget == TimeSpan.Zero) returns immediately without blocking on Store.Load.
                idx.Evict(dbSync, IndexLedgerTier.Children);
                using (var nonWait = await search.PrepareColdUnitsAsync(connId, needed, lookupReserveBytes: 0, lookupKeepFree: 0, waitBudget: TimeSpan.Zero, CancellationToken.None).WaitAsync(Wait))
                {
                    await blockEntered.Task.WaitAsync(Wait);
                    var returnedBeforeRelease = !nonWait.TimedOut && nonWait.LoadingUnits.Contains("DbSync") && !dbSync.IsHot(IndexLedgerTier.Children);
                    releaseBlock.Set();
                    await WaitUntilAsync(() => dbSync.IsHot(IndexLedgerTier.Children) && !search.HasActiveColdLoadForChecks(connId), Wait);
                    check(returnedBeforeRelease && dbSync.IsHot(IndexLedgerTier.Children) && Volatile.Read(ref timeoutHits) == 0 && Volatile.Read(ref releaseHits) > 0,
                        $"T-3c sync offload: waitBudget == 0 returns loading immediately while synchronous store load completes on background thread (returnedBeforeRelease={returnedBeforeRelease}, hot={dbSync.IsHot(IndexLedgerTier.Children)}, timeouts={Volatile.Read(ref timeoutHits)})");
                }

                // 2. Waiting path (finite waitBudget, e.g. completion's 300 ms budget) times out promptly when store load blocks synchronously.
                idx.Evict(dbSync, IndexLedgerTier.Children);
                blockEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
                releaseBlock.Reset();
                Interlocked.Exchange(ref releaseHits, 0);
                Interlocked.Exchange(ref timeoutHits, 0);
                using (var timedOut = await search.PrepareColdUnitsAsync(connId, needed, lookupReserveBytes: 0, lookupKeepFree: 0, waitBudget: TimeSpan.FromMilliseconds(50), CancellationToken.None).WaitAsync(Wait))
                {
                    await blockEntered.Task.WaitAsync(Wait);
                    var timedOutBeforeRelease = timedOut.TimedOut && timedOut.LoadingUnits.Contains("DbSync") && !dbSync.IsHot(IndexLedgerTier.Children);
                    releaseBlock.Set();
                    await WaitUntilAsync(() => dbSync.IsHot(IndexLedgerTier.Children) && !search.HasActiveColdLoadForChecks(connId), Wait);
                    check(timedOutBeforeRelease && dbSync.IsHot(IndexLedgerTier.Children) && Volatile.Read(ref timeoutHits) == 0 && Volatile.Read(ref releaseHits) > 0,
                        $"T-3c sync offload: finite waitBudget returns TimedOut=true while synchronous store load finishes in background (timedOutBeforeRelease={timedOutBeforeRelease}, hot={dbSync.IsHot(IndexLedgerTier.Children)}, timeouts={Volatile.Read(ref timeoutHits)})");
                }

                // 3. QueueColdUnitsNonBlocking returns immediately without blocking on synchronous Store.Load.
                idx.Evict(dbSync, IndexLedgerTier.Children);
                blockEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
                releaseBlock.Reset();
                Interlocked.Exchange(ref releaseHits, 0);
                Interlocked.Exchange(ref timeoutHits, 0);
                search.QueueColdUnitsNonBlocking(connId, needed);
                await blockEntered.Task.WaitAsync(Wait);
                var queuedBeforeRelease = !dbSync.IsHot(IndexLedgerTier.Children);
                releaseBlock.Set();
                await WaitUntilAsync(() => dbSync.IsHot(IndexLedgerTier.Children) && !search.HasActiveColdLoadForChecks(connId), Wait);
                check(queuedBeforeRelease && dbSync.IsHot(IndexLedgerTier.Children) && Volatile.Read(ref timeoutHits) == 0 && Volatile.Read(ref releaseHits) > 0,
                    $"T-3c sync offload: QueueColdUnitsNonBlocking returns immediately while synchronous store load completes on background thread (queuedBeforeRelease={queuedBeforeRelease}, hot={dbSync.IsHot(IndexLedgerTier.Children)}, timeouts={Volatile.Read(ref timeoutHits)})");
            }
            finally
            {
                releaseBlock.Set();
                search.Store.BlockOpening = null;
            }

            await WaitUntilAsync(() => !search.HasActiveColdLoadForChecks(connId) && search.ActiveLookupWaiters == 0, Wait);
            search.Forget(connId);
            await WaitUntilAsync(() => search.ActiveLookupWaiters == 0 && search.Budget.Used == 0, Wait);
            check(search.Budget.Used == 0, $"T-3c sync offload: drains budget to 0 (Used={search.Budget.Used})");
        }
        finally { try { Directory.Delete(dir, recursive: true); } catch { } }
    }

    private static void AmbiguousWildcardSchemaChecks(Action<bool, string> check)
    {
        // PR #1001 Should Fix #4: wildcard schema ("*") sets Ambiguous=true when >1 distinct schema owns the table name.
        var budget = new IndexBudget(1 << 24);
        var pool = new StringPool(budget);
        var b = new ObjectTable.Builder();
        b.Text("dbo");
        b.Text("sales");
        b.Text("Orders");
        b.Text("UniqueTbl");
        var t1 = b.Add("table", "Tables", null, "dbo", "Orders", null, false);
        var t2 = b.Add("table", "Tables", null, "sales", "Orders", null, false);
        var t3 = b.Add("table", "Tables", null, "sales", "UniqueTbl", null, false);
        var details = b.Details;
        var intTypeId = b.Text("int");
        var intType = details.AddType(intTypeId, -1, 56, 56, false, false);
        b.Text("Id");
        var c1 = b.Add("column", "Columns", null, null, "Id", null, false);
        b.Attach(c1, t1, false);
        details.SetTyped(c1, intType, 4, 10, 0, 1, TypedFlags.None);
        var c2 = b.Add("column", "Columns", null, null, "Id", null, false);
        b.Attach(c2, t2, false);
        details.SetTyped(c2, intType, 4, 10, 0, 1, TypedFlags.None);
        var c3 = b.Add("column", "Columns", null, null, "Id", null, false);
        b.Attach(c3, t3, false);
        details.SetTyped(c3, intType, 4, 10, 0, 1, TypedFlags.None);

        var table = b.Build();
        var copies = new object?[table.Texts.Count];
        for (var i = 0; i < copies.Length; i++)
            if (table.Texts[i] is { } text) copies[i] = pool.TryAcquire(text, 0, out _, force: true, namesTier: i < table.NameTextCount);
        var pooled = table.WithTexts(copies);
        var (names, children, definitions) = pooled.ComputeTierStructuralBytes(null, true);
        budget.Force(names + children + definitions);
        var db = new DatabaseIndex("MultiSchemaDb", pooled, names + children + definitions, modules: 0, cut: 0, pooled: true);
        var conn = new ConnectionIndex(budget, pool: pool);
        conn.Put(db);
        var lookup = new IndexLookup(conn, budget, building: false, new LookupLedger().Snapshot());

        var ambigResp = EditorLookup.Answer(lookup, new LanguageLookupArgs("11111111-1111-4111-8111-111111111111", [new(["MultiSchemaDb", "*", "Orders"], Details: true)]));
        var uniqResp = EditorLookup.Answer(lookup, new LanguageLookupArgs("11111111-1111-4111-8111-111111111111", [new(["MultiSchemaDb", "*", "UniqueTbl"], Details: true)]));
        check(ambigResp.Answers[0].Object?.Ambiguous == true,
            $"PR1001 SF4: wildcard schema lookup marks Ambiguous=true when dbo.Orders and sales.Orders both exist (ambig={ambigResp.Answers[0].Object?.Ambiguous})");
        check(uniqResp.Answers[0].Object?.Ambiguous is not true && uniqResp.Answers[0].Object?.Name == "UniqueTbl",
            $"PR1001 SF4: wildcard schema lookup stays unambiguous when only sales.UniqueTbl exists (name={uniqResp.Answers[0].Object?.Name}, ambig={uniqResp.Answers[0].Object?.Ambiguous})");
        conn.Dispose();

        // PR #1001 R2 Nit: Case-sensitive DB treats Sales.Orders and sales.Orders as distinct schemas (Ambiguous=true)
        var csBudget = new IndexBudget(1 << 24);
        var csPool = new StringPool(csBudget);
        var csB = new ObjectTable.Builder();
        csB.Text("Sales");
        csB.Text("sales");
        csB.Text("Orders");
        var csT1 = csB.Add("table", "Tables", null, "Sales", "Orders", null, false);
        var csT2 = csB.Add("table", "Tables", null, "sales", "Orders", null, false);
        var csDetails = csB.Details;
        var csIntId = csB.Text("int");
        var csIntType = csDetails.AddType(csIntId, -1, 56, 56, false, false);
        csB.Text("Id");
        var csC1 = csB.Add("column", "Columns", null, null, "Id", null, false);
        csB.Attach(csC1, csT1, false);
        csDetails.SetTyped(csC1, csIntType, 4, 10, 0, 1, TypedFlags.None);
        var csC2 = csB.Add("column", "Columns", null, null, "Id", null, false);
        csB.Attach(csC2, csT2, false);
        csDetails.SetTyped(csC2, csIntType, 4, 10, 0, 1, TypedFlags.None);
        var csTable = csB.Build();
        var csCopies = new object?[csTable.Texts.Count];
        for (var i = 0; i < csCopies.Length; i++)
            if (csTable.Texts[i] is { } text) csCopies[i] = csPool.TryAcquire(text, 0, out _, force: true, namesTier: i < csTable.NameTextCount);
        var csPooled = csTable.WithTexts(csCopies);
        var (csNames, csChildren, csDefs) = csPooled.ComputeTierStructuralBytes(null, true);
        csBudget.Force(csNames + csChildren + csDefs);
        var csDb = new DatabaseIndex("CsSchemaDb", csPooled, csNames + csChildren + csDefs, modules: 0, cut: 0, pooled: true) { CaseSensitive = true };
        var csConn = new ConnectionIndex(csBudget, pool: csPool);
        csConn.Put(csDb);
        var csLookup = new IndexLookup(csConn, csBudget, building: false, new LookupLedger().Snapshot());
        var csAmbigResp = EditorLookup.Answer(csLookup, new LanguageLookupArgs("11111111-1111-4111-8111-111111111111", [new(["CsSchemaDb", "*", "Orders"], Details: true)]));
        check(csAmbigResp.Answers[0].Object?.Ambiguous == true,
            $"PR1001 R2 Nit: case-sensitive DB marks Sales.Orders and sales.Orders as Ambiguous=true (ambig={csAmbigResp.Answers[0].Object?.Ambiguous})");
        csConn.Dispose();
    }

    private static async Task WaitUntilAsync(Func<bool> condition, TimeSpan timeout)
    {
        var deadline = Environment.TickCount64 + (long)timeout.TotalMilliseconds;
        while (!condition() && Environment.TickCount64 < deadline)
            await Task.Delay(10);
    }
}
