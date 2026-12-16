using System.Collections.Concurrent;
using System.Text.Json;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static class SqlLanguageChecks
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly TimeSpan CheckWait = TimeSpan.FromSeconds(15);
    private static JsonElement Element(object? value) => JsonSerializer.SerializeToElement(value, Json);
    private static async Task<string?> Code(Func<Task> run)
    {
        try { await run(); return null; }
        catch (RequestException error) { return error.Code; }
    }
    private static LanguageRequest Request(string? id = null, int version = 1, string text = "SELECT ", LanguageContext? context = null) =>
        new(id ?? Guid.NewGuid().ToString(), version, text, context ?? new("sqlserver"), TsqlLanguageService.EndPosition(text));

    public static async Task RunAsync(Action<bool, string> check)
    {
        using (var standalone = new TsqlLanguageService())
        {
            var status = standalone.Status();
            check(status.Configured && status.Completion && status.Hover && status.Refresh && status.Diagnostics && status.Reason is null,
                "in-process SQL language provider reports configured for completion, hover, refresh, and diagnostics with no external dependency");
            var offline = await standalone.CompleteAsync(Request(text: "SELECT @@ROW"), default);
            check(offline.Items.Any(i => i.Label == "@@ROWCOUNT"),
                "in-process ScriptDom completion works offline");
            var offlineDiag = await standalone.DiagnosticsAsync(new(Guid.NewGuid().ToString(), 1, "SELECT ( FROM dbo.T", new("sqlserver")), default);
            check(offlineDiag.Items.Count > 0 && offlineDiag.Items[0].Source == "sqlserver",
                "in-process ScriptDom syntax diagnostics work offline");
        }

        check(TsqlLanguageService.PositionInText("a\r\n🙂\rx\ny", new(1, 2))
            && !TsqlLanguageService.PositionInText("a\r\n🙂\rx\ny", new(1, 3))
            && TsqlLanguageService.EndPosition("a\r\n🙂\rx\ny") == new LanguagePosition(3, 1), "language positions use UTF-16 and treat CRLF as one line break");

        var refreshCalls = 0;
        var budget = new IndexBudget(1 << 20);
        var connIndex = new ConnectionIndex(budget);
        var people = new IndexedObject("table", "tables", "dbo", "People");
        var idCol = new IndexedObject("column", "columns", null, "PersonId", "table", "dbo", "People");
        connIndex.Put(new DatabaseIndex("One", ObjectTable.Of([people, idCol]), 0, 0, 0) { CaseSensitive = false });
        var twoTable = new IndexedObject("table", "tables", "dbo", "Orders");
        var orderCol = new IndexedObject("column", "columns", null, "OrderId", "table", "dbo", "Orders");
        connIndex.Put(new DatabaseIndex("Two", ObjectTable.Of([twoTable, orderCol]), 0, 0, 0) { CaseSensitive = false });
        var lookup = new IndexLookup(connIndex, budget, false, new LookupLedger().Snapshot());

        var id = Guid.NewGuid().ToString();
        var connectionId = Guid.NewGuid().ToString();
        using (var sql = new TsqlLanguageService(
            indexLookup: cid => cid == connectionId ? lookup : null,
            refreshIndex: (_, _) => { Interlocked.Increment(ref refreshCalls); return Task.FromResult(true); }))
        {
            var request = Request(id, text: "SELECT * FROM dbo.Peop", context: new("sqlserver", connectionId, "One"));
            var first = await sql.CompleteAsync(request, default);
            check(first.Items.Any(item => item.Label == "[People]" && item.TextEdit?.NewText == "[People]"),
                "in-process SQL completion resolves indexed tables with bracketed text edits");

            var hoverReq = new LanguageRequest(id, 2, "SELECT p.PersonId FROM dbo.People AS p", new("sqlserver", connectionId, "One"), new(0, 12));
            var freshHover = await sql.HoverAsync(hoverReq, default);
            check(freshHover is not null && freshHover.Contents.Contains("PersonId", StringComparison.Ordinal),
                "in-process SQL hover describes indexed columns");

            check(await Code(async () => await sql.CompleteAsync(request, default)) == "STALE", "SQL provider refuses a stale version before publishing completion");
            check(await Code(async () => await sql.CompleteAsync(hoverReq with { Text = "different", Position = new(0, 0) }, default)) == "STALE",
                "SQL provider refuses different text under an already accepted version");

            var otherDb = await sql.HoverAsync(new(id, 3, "SELECT o.OrderId FROM dbo.Orders AS o", new("sqlserver", connectionId, "Two"), new(0, 12)), default);
            check(otherDb is not null && otherDb.Contents.Contains("OrderId", StringComparison.Ordinal),
                "switching database reads that database from IndexLookup in-process");

            var refreshed = await sql.RefreshAsync(new(id, 3, "SELECT o.OrderId FROM dbo.Orders AS o", new("sqlserver", connectionId, "Two")), default);
            check(refreshed.Refreshed && refreshCalls == 1,
                "SQL Server cache refresh invokes index refresh in-process");
            check(!(await sql.RefreshAsync(new(Guid.NewGuid().ToString(), 1, "SELECT 1", new("sqlserver")), default)).Refreshed && refreshCalls == 1,
                "disconnected refresh reports no database cache without invoking index refresh");
            check(await Code(async () => await sql.RefreshAsync(new(id, 2, "SELECT o.OrderId FROM dbo.Orders AS o", new("sqlserver", connectionId, "Two")), default)) == "STALE"
                && await Code(async () => await sql.RefreshAsync(new(id, 3, "SELECT o.OrderId FROM dbo.Orders AS o", new("sqlserver", connectionId, "One")), default)) == "STALE",
                "stale versions and mismatched contexts are refused before any refresh runs");

            var diagBad = await sql.DiagnosticsAsync(new(id, 4, "SELECT o.MissingOrderCol FROM dbo.Orders AS o", new("sqlserver", connectionId, "Two")), default);
            check(diagBad.Version == 4 && diagBad.Items.Any(i => i.Code == "SQL207" && i.Message.Contains("MissingOrderCol", StringComparison.Ordinal)),
                "in-process SQL diagnostics report unknown columns against the active database in IndexLookup");

            check((await sql.CloseAsync(id, default)).Closed && !(await sql.CloseAsync(id, default)).Closed, "closing SQL language documents releases lifecycle state and is idempotent");
            var reopened = await sql.CompleteAsync(Request(id, 1, "SELECT * FROM dbo.Peop", new("sqlserver", connectionId, "One")), default);
            check(reopened.Items.Any(i => i.Label == "[People]"), "closed document IDs can reopen with a fresh version sequence");
        }
        connIndex.Dispose();

        // Broker routing, suspension, document cap LRU reclamation, and busy refusal.
        var firstProvider = new StubProvider("sqlserver");
        var secondProvider = new StubProvider("postgresql");
        using (var broker = new LanguageServiceBroker([firstProvider, secondProvider]))
        {
            var request = Request();
            await broker.CompleteAsync(request, default);
            await broker.CompleteAsync(request with { Context = new("postgresql") }, default);
            check(firstProvider.Closes == 1 && secondProvider.Requests == 1 && broker.Status().Providers.Count == 2,
                "provider registry dispatches a second engine and closes the former provider on context change");
            check(await Code(async () => await broker.CompleteAsync(request with { Context = new("bigquery") }, default)) == "INVALID_PARAMS",
                "broker rejects unavailable engines rather than routing them to T-SQL");
            using (broker.Suspend())
                check(await Code(async () => await broker.CompleteAsync(request, default)) == "BUSY" && firstProvider.Resets == 1 && secondProvider.Resets == 1,
                    "database-management suspension resets every provider and prevents metadata reconnection");
            await broker.CompleteAsync(request, default);
            check(firstProvider.Requests == 2, "language requests resume after the management suspension ends");
        }

        await BrokerLifecycleChecks(check);
        await ParseWorkerAndFingerprintChecks(check);

        check(await Code(() => { TsqlLanguageService.Validate(Request(text: new string('x', 250_001))); return Task.CompletedTask; }) == "INVALID_PARAMS",
            "backend independently bounds SQL language documents");

        using var service = new SqlService();
        var strict = new JsonSerializerOptions(JsonSerializerDefaults.Web) { UnmappedMemberHandling = System.Text.Json.Serialization.JsonUnmappedMemberHandling.Disallow };
        try
        {
            await service.DispatchAsync("language.status", Element(new { unexpected = true }), strict);
            check(false, "language status rejects unexpected request properties");
        }
        catch (JsonException) { check(true, "language status rejects unexpected properties for ProtocolHost's INVALID_PARAMS response"); }

        // Microsoft Entra ID: completion, hover, AND live diagnostics all work end-to-end via ScriptDom + IndexLookup.
        var entra = service.Register("Server=unused;Authentication=Active Directory Interactive", ServerProfile.Fallback("16.0"), "EntraDb");
        var entraTable = new IndexedObject("table", "tables", "dbo", "EntraCustomers");
        var entraCol = new IndexedObject("column", "columns", null, "TenantName", "table", "dbo", "EntraCustomers");
        service.Search.Held(entra).Put(new DatabaseIndex("EntraDb", ObjectTable.Of([entraTable, entraCol]), 0, 0, 0) { CaseSensitive = false });

        check(service.LanguageActiveDatabase(new("sqlserver", entra)) == "EntraDb",
            "Microsoft Entra ID resolves active database for in-process ScriptDom completion, hover, and diagnostics");
        var entraDoc = Guid.NewGuid().ToString();
        var entraComp = (LanguageCompletionResult)await service.DispatchAsync("language.complete", Element(new LanguageRequest(
            entraDoc, 1, "SELECT c. FROM dbo.EntraCustomers AS c", new("sqlserver", entra, "EntraDb"), new(0, 9))), strict);
        check(entraComp.Items.Any(i => i.Label == "[TenantName]"),
            "Microsoft Entra ID SQL Server connections complete table columns via ScriptDom + IndexLookup");
        var entraHover = (LanguageHover?)await service.DispatchAsync("language.hover", Element(new LanguageRequest(
            entraDoc, 2, "SELECT c.TenantName FROM dbo.EntraCustomers AS c", new("sqlserver", entra, "EntraDb"), new(0, 12))), strict);
        check(entraHover is not null && entraHover.Contents.Contains("TenantName", StringComparison.Ordinal) && entraHover.Contents.Contains("EntraCustomers", StringComparison.Ordinal),
            "Microsoft Entra ID SQL Server connections serve column hover via ScriptDom + IndexLookup");
        var entraDiag = (LanguageDiagnosticResult)await service.DispatchAsync("language.diagnostics", Element(new LanguageRefreshRequest(
            entraDoc, 3, "SELECT c.MissingCol FROM dbo.EntraCustomers AS c", new("sqlserver", entra, "EntraDb"))), strict);
        check(entraDiag.Items.Any(i => i.Code == "SQL207" && i.Message.Contains("MissingCol", StringComparison.Ordinal)),
            "Microsoft Entra ID SQL Server connections serve live catalog-binding diagnostics via ScriptDom + IndexLookup");
        check(service.LaneOf("language.close") == Varia.Backend.Protocol.RequestLane.Control, "language close can cancel requests without waiting for a metadata lane");
        check(service.LaneOf("language.refresh") == Varia.Backend.Protocol.RequestLane.Control, "language refresh can supersede a pending completion without waiting for a metadata lane");
    }

    private static async Task BrokerLifecycleChecks(Action<bool, string> check)
    {
        var provider = new StubProvider("sqlserver") { CloseRelease = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        using (var broker = new LanguageServiceBroker([provider]))
        {
            var request = Request();
            await broker.CompleteAsync(request, default);
            var closing = broker.CloseAsync(request.DocumentId, default);
            await provider.CloseStarted.Task.WaitAsync(CheckWait);
            check((await closing.WaitAsync(CheckWait)).Closed && !provider.CloseRelease.Task.IsCompleted,
                "broker accepts slow document cleanup before the provider's cleanup finishes");
            var replacement = request with { Context = new("sqlserver", Guid.NewGuid().ToString(), "Two") };
            var next = broker.CompleteAsync(replacement, default);
            var refresh = broker.RefreshAsync(new(replacement.DocumentId, replacement.Version, replacement.Text, replacement.Context), default);
            check(!next.IsCompleted && !refresh.IsCompleted && provider.Requests == 1, "requests registered after an accepted close wait for the next binding");
            provider.CloseRelease.TrySetResult();
            check((await next.WaitAsync(CheckWait)).Items.Count == 0 && (await refresh.WaitAsync(CheckWait)).Refreshed && provider.Requests == 2,
                "new context work resumes after accepted-close cleanup instead of receiving a stale binding error");
        }

        // At the document cap, the broker reclaims the least recently used idle document.
        var capped = new StubProvider("sqlserver");
        using (var broker = new LanguageServiceBroker([capped]))
        {
            var open = Enumerable.Range(0, LanguageServiceBroker.MaxDocuments).Select(_ => Request()).ToArray();
            foreach (var document in open) await broker.CompleteAsync(document, default);
            await broker.CompleteAsync(open[0] with { Version = 2 }, default);
            var extra = Request();
            var admitted = (await broker.CompleteAsync(extra, default).WaitAsync(CheckWait)).Items.Count == 0;
            check(admitted && capped.Closed.SequenceEqual([open[1].DocumentId]) && capped.Requests == LanguageServiceBroker.MaxDocuments + 2,
                "at the document cap the broker reclaims the least recently used idle document and admits the new one");
            await broker.CompleteAsync(open[1] with { Version = 2 }, default).WaitAsync(CheckWait);
            check(capped.Closed.SequenceEqual([open[1].DocumentId, open[2].DocumentId]), "a reclaimed document opens again on its next request, reclaiming the next idle one");
        }

        // A description runs outside the serial document gate, but its owner is still busy.
        var describing = new StubProvider("sqlserver");
        using (var broker = new LanguageServiceBroker([describing]))
        using (var stop = new CancellationTokenSource())
        {
            var connection = Guid.NewGuid().ToString();
            var oldest = Request(text: "SELECT 1", context: new("sqlserver", connection, "One"));
            var nextIdle = Request();
            await broker.CompleteAsync(oldest, default);
            await broker.CompleteAsync(nextIdle, default);
            for (var i = 2; i < LanguageServiceBroker.MaxDocuments; i++) await broker.CompleteAsync(Request(), default);
            var request = new DescribeOutputRequest(Guid.NewGuid().ToString(), oldest.DocumentId, connection, 1, 0, "One", oldest.Version, oldest.Text);
            check(broker.BeginDescribe(request, "One", stop), "start a description on the oldest document at the cap");
            await broker.CompleteAsync(Request(), default).WaitAsync(CheckWait);
            check(describing.Closed.SequenceEqual([nextIdle.DocumentId]) && broker.DescribeCurrent(oldest.DocumentId, stop),
                "a new document reclaims an idle binding without cancelling an active description");
            broker.EndDescribe(oldest.DocumentId);
            await broker.CompleteAsync(Request(), default).WaitAsync(CheckWait);
            check(describing.Closed.SequenceEqual([nextIdle.DocumentId, oldest.DocumentId]),
                "an idle document can be reclaimed again once its description finishes");
        }

        var draining = new StubProvider("sqlserver");
        using (var broker = new LanguageServiceBroker([draining]))
        {
            var open = Enumerable.Range(0, LanguageServiceBroker.MaxDocuments).Select(_ => Request()).ToArray();
            foreach (var document in open) await broker.CompleteAsync(document, default);
            draining.CloseRelease = new(TaskCreationOptions.RunContinuationsAsynchronously);
            var closing = broker.CloseAsync(open[^1].DocumentId, default);
            await draining.CloseStarted.Task.WaitAsync(CheckWait);
            var waiting = broker.CompleteAsync(Request(), default);
            var held = !waiting.IsCompleted;
            draining.CloseRelease.TrySetResult();
            await waiting.WaitAsync(CheckWait);
            await closing.WaitAsync(CheckWait);
            check(held && draining.Closed.SequenceEqual([open[^1].DocumentId]),
                "at the document cap a new document waits for a close already under way rather than releasing a live idle one");
        }

        var busy = new StubProvider("sqlserver") { CompleteRelease = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        using (var broker = new LanguageServiceBroker([busy]))
        {
            var held = Enumerable.Range(0, LanguageServiceBroker.MaxDocuments).Select(_ => broker.CompleteAsync(Request(), default)).ToArray();
            var all = SpinWait.SpinUntil(() => Volatile.Read(ref busy.Requests) == LanguageServiceBroker.MaxDocuments, CheckWait);
            string? refused = null;
            try { await broker.CompleteAsync(Request(), default).WaitAsync(CheckWait); }
            catch (RequestException error) { refused = error.Code; }
            busy.CompleteRelease.TrySetResult();
            await Task.WhenAll(held).WaitAsync(CheckWait);
            check(all && refused == "BUSY" && busy.Closes == 0, "at the document cap with every document in use, a new document is refused BUSY and none is reclaimed");
        }
    }

    private static async Task ParseWorkerAndFingerprintChecks(Action<bool, string> check)
    {
        // Dual ScriptDom parse workers (fe-editor-language-5): a blocked background diagnostics parse never blocks
        // foreground completion, hover, or Go To Definition, and a blocked foreground parse never blocks diagnostics.
        var bgStarted = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        var bgRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var bgTask = Task.Run(() => TsqlScopeReader.RunOnBackgroundParseThread(() =>
        {
            bgStarted.TrySetResult(Environment.CurrentManagedThreadId);
            bgRelease.Task.GetAwaiter().GetResult();
            return 1;
        }, CancellationToken.None));
        int bgThread;
        int fgThread;
        TsqlCompletionContext fgCompletion;
        DefinitionLookup? fgDefinition;
        try
        {
            bgThread = await bgStarted.Task.WaitAsync(CheckWait);
            fgThread = await Task.Run(() => TsqlScopeReader.RunOnParseThread(() => Environment.CurrentManagedThreadId, CancellationToken.None)).WaitAsync(CheckWait);
            fgCompletion = await Task.Run(() => TsqlScopeReader.ReadCompletion("WITH c AS (SELECT 1 AS Id) SELECT c. FROM c", new(0, 36), "One")).WaitAsync(CheckWait);
            fgDefinition = await Task.Run(() => DefinitionNames.Find("SELECT p.PersonId FROM dbo.People AS p", new(0, 12))).WaitAsync(CheckWait);
        }
        finally
        {
            bgRelease.TrySetResult();
            await bgTask.WaitAsync(CheckWait);
        }

        var fgStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fgRelease = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var fgTask = Task.Run(() => TsqlScopeReader.RunOnParseThread(() =>
        {
            fgStarted.TrySetResult();
            fgRelease.Task.GetAwaiter().GetResult();
            return 1;
        }, CancellationToken.None));
        LanguageDiagnosticResult bgDiagnostics;
        try
        {
            await fgStarted.Task.WaitAsync(CheckWait);
            bgDiagnostics = await Task.Run(() => TsqlDiagnosticService.Analyze(
                new LanguageRefreshRequest(Guid.NewGuid().ToString(), 1, "SELECT ( FROM dbo.T", new("sqlserver")),
                lookup: null,
                defaultDatabase: null)).WaitAsync(CheckWait);
        }
        finally
        {
            fgRelease.TrySetResult();
            await fgTask.WaitAsync(CheckWait);
        }
        check(fgThread != bgThread
            && fgCompletion.Site == TsqlSiteKind.Member && fgCompletion.Ctes.Count == 1
            && fgDefinition is { Candidates.Count: > 0 }
            && bgDiagnostics.Items.Count > 0,
            "foreground completion/definition and background diagnostics run on separate 32 MB ScriptDom parse worker threads without blocking each other");

        // Broker fingerprint pass-through (fe-editor-language-6): LanguageServiceBroker computes SHA-256 once per request
        // and passes it through PrepassAsync/CompleteAsync/HoverAsync/DiagnosticsAsync/RefreshAsync so TsqlLanguageService
        // performs zero redundant hashes; direct standalone calls hash once (not twice).
        var fpDoc = Guid.NewGuid().ToString();
        var fpConn = Guid.NewGuid().ToString();
        var fpBudget = new IndexBudget(1 << 20);
        var fpIndex = new ConnectionIndex(fpBudget);
        fpIndex.Put(new DatabaseIndex("One", ObjectTable.Of([
            new IndexedObject("table", "tables", "dbo", "People"),
            new IndexedObject("column", "columns", null, "PersonId", "table", "dbo", "People")
        ]), 0, 0, 0) { CaseSensitive = false });
        var fpLookup = new IndexLookup(fpIndex, fpBudget, false, new LookupLedger().Snapshot());
        try
        {
            using var provider = new TsqlLanguageService(indexLookup: cid => cid == fpConn ? fpLookup : null);
            using var broker = new LanguageServiceBroker([provider]);
            var ctx = new LanguageContext("sqlserver", fpConn, "One");
            var comp = await broker.CompleteAsync(new LanguageRequest(fpDoc, 1, "SELECT * FROM dbo.Peop", ctx, new(0, 22)), default);
            var hover = await broker.HoverAsync(new LanguageRequest(fpDoc, 2, "SELECT p.PersonId FROM dbo.People AS p", ctx, new(0, 12)), default);
            var diag = await broker.DiagnosticsAsync(new LanguageDiagnosticsRequest(fpDoc, 3, "SELECT p.Missing FROM dbo.People AS p", ctx), default);
            var refresh = await broker.RefreshAsync(new LanguageRefreshRequest(fpDoc, 3, "SELECT p.Missing FROM dbo.People AS p", ctx), default);
            var staleSameVersion = await Code(async () => await broker.CompleteAsync(new LanguageRequest(fpDoc, 3, "SELECT 1", ctx, new(0, 8)), default));
            check(comp.Items.Any(i => i.Label == "[People]")
                && hover is not null && hover.Contents.Contains("PersonId", StringComparison.Ordinal)
                && diag.Items.Any(i => i.Code == "SQL207")
                && refresh.Refreshed
                && staleSameVersion == "STALE"
                && provider.FingerprintComputations == 0,
                "LanguageServiceBroker passes its computed SHA-256 fingerprint to TsqlLanguageService across completion, hover, diagnostics, and refresh (zero redundant hashes): computations=" + provider.FingerprintComputations);

            using var standalone = new TsqlLanguageService(indexLookup: cid => cid == fpConn ? fpLookup : null);
            var soloDoc = Guid.NewGuid().ToString();
            await standalone.CompleteAsync(new LanguageRequest(soloDoc, 1, "SELECT * FROM dbo.Peop", ctx, new(0, 22)), default);
            var afterComplete = standalone.FingerprintComputations;
            await standalone.HoverAsync(new LanguageRequest(soloDoc, 2, "SELECT p.PersonId FROM dbo.People AS p", ctx, new(0, 12)), default);
            var afterHover = standalone.FingerprintComputations;
            check(afterComplete == 1 && afterHover == 2,
                "standalone TsqlLanguageService computes SHA-256 once per completion/hover request instead of twice: afterComplete=" + afterComplete + ", afterHover=" + afterHover);

            // H6e: Cancellation callbacks in LanguageServiceBroker and TsqlLanguageService run outside lock(gate) so cross-thread re-entry never deadlocks.
            static bool ProbeOffThread(Action probe)
            {
                var done = false;
                var thread = new Thread(() => { probe(); done = true; }) { IsBackground = true };
                thread.Start();
                return thread.Join(TimeSpan.FromSeconds(15)) && done;
            }
            var callbackProvider = new CancelProbeProvider("sqlserver");
            using (var cancelBroker = new LanguageServiceBroker([callbackProvider]))
            {
                callbackProvider.OnCancel = () => ProbeOffThread(() => cancelBroker.ActiveDatabases(fpConn));
                var cancelDoc = Guid.NewGuid().ToString();
                var diagTask = cancelBroker.DiagnosticsAsync(new LanguageDiagnosticsRequest(cancelDoc, 1, "SELECT 1", ctx), default);
                await callbackProvider.Started.Task.WaitAsync(CheckWait);
                // Foreground completion preempts background diagnostics; its cancel callback must acquire broker.gate from another thread.
                await cancelBroker.CompleteAsync(new LanguageRequest(cancelDoc, 2, "SELECT 1", ctx, new(0, 8)), default);
                try { await diagTask; } catch (RequestException) { }
                var preemptUnlocked = callbackProvider.CallbackSucceeded;

                callbackProvider.ResetProbe();
                var closeDoc = Guid.NewGuid().ToString();
                var inflight = cancelBroker.DiagnosticsAsync(new LanguageDiagnosticsRequest(closeDoc, 1, "SELECT 1", ctx), default);
                await callbackProvider.Started.Task.WaitAsync(CheckWait);
                await cancelBroker.CloseAsync(closeDoc, default);
                try { await inflight; } catch (RequestException) { }
                var closeUnlocked = callbackProvider.CallbackSucceeded;

                // RefreshAsync cancelling an active request AND invoking provider.RefreshAsync on an uncontended Serial path
                // must both run completely outside broker.gate.
                callbackProvider.ResetProbe();
                var refreshProviderUnlocked = false;
                callbackProvider.OnRefresh = () => Volatile.Write(ref refreshProviderUnlocked, ProbeOffThread(() => cancelBroker.ActiveDatabases(fpConn)));
                var refreshDoc = Guid.NewGuid().ToString();
                var refreshTarget = cancelBroker.DiagnosticsAsync(new LanguageDiagnosticsRequest(refreshDoc, 1, "SELECT 1", ctx), default);
                await callbackProvider.Started.Task.WaitAsync(CheckWait);
                await cancelBroker.RefreshAsync(new LanguageRefreshRequest(refreshDoc, 1, "SELECT 1", ctx), default);
                try { await refreshTarget; } catch (RequestException) { }
                var refreshCancelUnlocked = callbackProvider.CallbackSucceeded;
                var refreshRunAfterCancelUnlocked = Volatile.Read(ref refreshProviderUnlocked);

                Volatile.Write(ref refreshProviderUnlocked, false);
                var uncontendedDoc = Guid.NewGuid().ToString();
                await cancelBroker.RefreshAsync(new LanguageRefreshRequest(uncontendedDoc, 1, "SELECT 1", ctx), default);
                var refreshUncontendedUnlocked = Volatile.Read(ref refreshProviderUnlocked);
                check(preemptUnlocked && closeUnlocked && refreshCancelUnlocked && refreshRunAfterCancelUnlocked && refreshUncontendedUnlocked,
                    $"LanguageServiceBroker cancels tokens and runs RefreshAsync outside lock(gate): preempt={preemptUnlocked} close={closeUnlocked} refreshCancel={refreshCancelUnlocked} refreshRun={refreshRunAfterCancelUnlocked} refreshUncontended={refreshUncontendedUnlocked}");
            }

            var svcStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var svcUnlocked = false;
            TsqlLanguageService? svcRef = null;
            using (var cancelSvc = new TsqlLanguageService(
                refreshIndex: async (_, ct) =>
                {
                    var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    using var reg = ct.Register(() =>
                    {
                        Volatile.Write(ref svcUnlocked, ProbeOffThread(() => svcRef!.Reset()));
                        cancelled.TrySetResult();
                    });
                    svcStarted.TrySetResult();
                    await cancelled.Task;
                    ct.ThrowIfCancellationRequested();
                    return true;
                }))
            {
                svcRef = cancelSvc;
                var svcDoc = Guid.NewGuid().ToString();
                var refreshTask = cancelSvc.RefreshAsync(new LanguageRefreshRequest(svcDoc, 1, "SELECT 1", ctx), default);
                await svcStarted.Task.WaitAsync(CheckWait);
                await cancelSvc.CloseAsync(svcDoc, default);
                try { await refreshTask; } catch (RequestException) { }
                check(Volatile.Read(ref svcUnlocked), "TsqlLanguageService cancels active document tokens outside lock(gate)");
            }
        }
        finally
        {
            fpIndex.Dispose();
        }
    }

    private sealed class CancelProbeProvider(string id) : ILanguageServiceProvider
    {
        public string Id { get; } = id;
        public TaskCompletionSource Started { get; private set; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public Func<bool>? OnCancel { get; set; }
        public Action? OnRefresh { get; set; }
        private bool callbackSucceeded;
        public bool CallbackSucceeded => Volatile.Read(ref callbackSucceeded);
        public void ResetProbe() { Started = new(TaskCreationOptions.RunContinuationsAsynchronously); Volatile.Write(ref callbackSucceeded, false); }
        public LanguageProviderStatus Status() => new(Id, true, true, true, Refresh: true, Diagnostics: true);
        public Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token) => Task.FromResult(new LanguageCompletionResult([], false));
        public Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token) => Task.FromResult<LanguageHover?>(null);
        public async Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token)
        {
            var cancelled = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            using var reg = token.Register(() =>
            {
                Volatile.Write(ref callbackSucceeded, OnCancel?.Invoke() ?? false);
                cancelled.TrySetResult();
            });
            Started.TrySetResult();
            await cancelled.Task;
            token.ThrowIfCancellationRequested();
            return new(request.Version, []);
        }
        public Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token)
        {
            OnRefresh?.Invoke();
            return Task.FromResult(new LanguageRefreshResult(true));
        }
        public Task<LanguageCloseResult> CloseAsync(string documentId, CancellationToken token) => Task.FromResult(new LanguageCloseResult(true));
        public Task ForgetConnectionAsync(string id) => Task.CompletedTask;
        public void Reset() { }
        public void Dispose() { }
    }

    private sealed class StubProvider(string id) : ILanguageServiceProvider
    {
        public string Id { get; } = id;
        public int Requests;
        public int Closes;
        public int Resets;
        public readonly ConcurrentQueue<string> Closed = new();
        public readonly TaskCompletionSource CloseStarted = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource? CloseRelease;
        public TaskCompletionSource? CompleteRelease;
        public LanguageProviderStatus Status() => new(Id, true, true, true, Refresh: true, Diagnostics: true);
        public async Task<LanguageCompletionResult> CompleteAsync(LanguageRequest request, CancellationToken token)
        {
            Interlocked.Increment(ref Requests);
            if (CompleteRelease is { } release) await release.Task.WaitAsync(token);
            return new([], false);
        }
        public Task<LanguageHover?> HoverAsync(LanguageRequest request, CancellationToken token) => Task.FromResult<LanguageHover?>(null);
        public Task<LanguageDiagnosticResult> DiagnosticsAsync(LanguageDiagnosticsRequest request, CancellationToken token) => Task.FromResult(new LanguageDiagnosticResult(request.Version, []));
        public Task<LanguageRefreshResult> RefreshAsync(LanguageRefreshRequest request, CancellationToken token) => Task.FromResult(new LanguageRefreshResult(true));
        public async Task<LanguageCloseResult> CloseAsync(string documentId, CancellationToken token)
        {
            CloseStarted.TrySetResult();
            if (CloseRelease is { } release) await release.Task.WaitAsync(token);
            Closed.Enqueue(documentId);
            Interlocked.Increment(ref Closes);
            return new(true);
        }
        public Task ForgetConnectionAsync(string id) => Task.CompletedTask;
        public void Reset() => Interlocked.Increment(ref Resets);
        public void Dispose() { CloseRelease?.TrySetResult(); CompleteRelease?.TrySetResult(); }
    }
}
