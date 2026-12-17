using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using Varia.Backend.BigQuery;
using Varia.Backend.Explorer;
using Varia.Backend.Language;
using Varia.Backend.Protocol;
using Varia.Backend.Search;

namespace Varia.Backend.Tests;

internal static class QueryHintChecks
{
    private static readonly TimeSpan Limit = TimeSpan.FromSeconds(20);
    private static readonly JsonSerializerOptions Wire = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        UnmappedMemberHandling = JsonUnmappedMemberHandling.Disallow
    };

    private static string Id() => Guid.NewGuid().ToString();
    private static QueryHintRequest Request(string provider = Providers.SqlServer, string? id = null) =>
        new(Id(), Id(), 1, "SELECT x", new(provider, id), ["outputType", "nullability"], new(7, 8));

    private static async Task<string> Code(Func<Task> run)
    {
        try { await run().WaitAsync(Limit); return "ok"; }
        catch (RequestException error) { return error.Code; }
        catch (OperationCanceledException) { return "CANCELLED"; }
    }

    public static async Task RunAsync(Action<bool, string> check)
    {
        await Dispatch(check);
        await Adapters(check);
        await Cancellation(check);
        await ResetDuringCancellation(check);
        Bounds(check);
        ProjectionTypes(check, Providers.SqlServer);
        ProjectionTypes(check, Providers.BigQuery);
        await QueryRunEvidenceChecks.RunAsync(check);
    }

    private static async Task Dispatch(Action<bool, string> check)
    {
        var fake = new BigQueryFake().On("GET", @"http://localhost:9050/bigquery/v2/projects",
            new BigQueryFake.Reply(200, "{\"projects\":[{\"id\":\"varia-emulator\"}]}"));
        using var service = new SqlService(CheckStores.Unprobed(), bigQuery:
            new BigQueryEnvironment(new Uri("http://localhost:9050/"), fake.Factory, new SubjectTokens([])));
        Task<object> Invoke(object value, string method = "language.queryHints") =>
            service.DispatchAsync(method, JsonSerializer.SerializeToElement(value, Wire), Wire);
        var sqlId = service.Register("Server=unused", ServerProfile.Fallback("16.0") with { Contained = true }, "One");
        var bq = (ConnectionInfo)await Invoke(new { provider = "bigquery", project = "varia-emulator", authentication = "gcloud",
            credential = new { source = "anonymous" } }, "connections.connect");
        var seen = fake.Seen.Count;
        GoogleSqlQueryHintChecks.Run(check, service.BigQuery.Find(bq.Id)!);
        await QueryCtePreviewChecks.Run(check, service, sqlId, bq.Id, Wire);
        check(service.Methods.Contains("language.queryHints") && service.LaneOf("language.queryHints") == RequestLane.Metadata &&
            ((LanguageStatus)await Invoke(new { }, "language.status")).Providers is [{ Id: Providers.SqlServer }],
            "HELLO advertises background hints for both providers without advertising GoogleSQL IntelliSense");

        var request = Request();
        foreach (var invalid in new QueryHintRequest[]
        {
            request with { RequestId = "bad" }, request with { DocumentId = "bad" }, request with { Version = 0 },
            request with { Text = new string('x', 250_001) }, request with { Text = "a🙂", Focus = new(1, 2) },
            request with { Text = "a\r\n", Focus = new(2, 3) }, request with { Focus = new(7, 7) }, request with { Focus = new(7, 9) },
            request with { Families = [] }, request with { Families = ["lineage", "lineage"] }, request with { Families = ["typo"] },
            request with { Families = ["viewJob"] }, Request("bigquery") with { Families = ["objectIndexes"] },
            request with { Context = new("postgresql") }, request with { Context = new("sqlserver", "bad") },
            request with { Context = new("sqlserver", Database: new string('x', 129)) },
            request with { Context = new("sqlserver", Database: "a\u202Eb") }, request with { Context = new("sqlserver", Dataset: "d") },
            request with { Context = new("bigquery", Database: "One") }, request with { Context = new("bigquery", Project: "x") },
            request with { Context = new("bigquery", Dataset: new string('x', 1025)) }
        })
            check(await Code(() => Invoke(invalid)) == "INVALID_PARAMS", "reject malformed hint identity, scope, family or UTF-16 span");
        foreach (var edit in new Action<JsonObject>[] { o => o.Remove("requestId"), o => o["version"] = "1",
            o => o["extra"] = true, o => o["context"]!["database"] = null, o => o["focus"]!.AsObject().Remove("start") })
        {
            var json = JsonSerializer.SerializeToNode(request, Wire)!.AsObject();
            edit(json);
            check(await Code(() => Invoke(json)) == "INVALID_PARAMS", "strict hint request includes required nested members");
        }

        check(await Code(() => Invoke(Request("sqlserver", bq.Id))) == "UNSUPPORTED_PROVIDER" &&
            await Code(() => Invoke(Request("bigquery", sqlId))) == "UNSUPPORTED_PROVIDER" &&
            await Code(() => Invoke(request with { Context = new("sqlserver", sqlId, "Other") })) == "INVALID_PARAMS" &&
            await Code(() => Invoke(request with { Context = new("bigquery", bq.Id, Project: "foreign-project") })) == "INVALID_PARAMS",
            "check live handle, provider, contained database and billing project independently");
        foreach (var (provider, id) in new[] { ("sqlserver", sqlId), ("bigquery", bq.Id) })
        {
            var local = Request(provider) with { Text = "SELECT 1" };
            var result = (QueryHintResult)await Invoke(local);
            check(result is { AttachSequence: null, IsIncomplete: false, Items: [{ Kind: "scope", ReturnsRows: true },
                    { Kind: "output", Type.Value.Base: var type, Nullable.Value: false }] } &&
                type == (provider == Providers.SqlServer ? "int" : "INT64") &&
                await Invoke(new { local.DocumentId }, "language.close") is LanguageCloseResult { Closed: true },
                "disconnected hints need no index and release the shared document");
            async Task<QueryHintResult> Actions(string text, string[] families, QueryHintSpan? focus = null)
            {
                var input = Request(provider, id) with { Text = text, Families = families, Focus = focus };
                var answer = (QueryHintResult)await Invoke(input);
                await Invoke(new { input.DocumentId }, "language.close");
                return answer;
            }
            async Task<IReadOnlyList<QueryRunAnchor>?> Anchors(string text) => (await Actions(text, ["run"])).Executions;
            var prefix = string.Concat(Enumerable.Repeat("SELECT 1;\n", QueryRunAnchors.Limit));
            var longScript = prefix + "SELECT 2";
            check(await Actions(longScript, ["run"]) is { Executions: null, Reasons: ["budget"] } &&
                await Actions(longScript, ["run"], new(prefix.Length, prefix.Length + 1)) is
                    { Executions: [{ Kind: "select", VerifiedRead: true, Span.Start: var late }] } && late == prefix.Length,
                "a focused query hint reports only the covered action after reaching the script limit");
            var ctes = string.Concat(Enumerable.Repeat("WITH c AS (SELECT 1 AS n) SELECT n FROM c;\n", 31));
            var overflow = ctes + "WITH a AS (SELECT 1 AS n), b AS (SELECT n FROM a) SELECT n FROM b";
            check(await Actions(overflow, ["ctePreview"]) is { CtePreviews.Count: 31, Reasons: ["budget"] } &&
                await Actions(overflow, ["ctePreview"], new(ctes.Length, ctes.Length + 1)) is
                    { CtePreviews: [{ Name: "a" }, { Name: "b" }] },
                "a capped statement keeps both CTEs together for explicit inspection");
            const string named = "SELECT 1;\n-- #Name=\"Named\"\nSELECT 2";
            check(await Actions(named, ["run"], new(named.Length - 1, named.Length)) is { Executions: null },
                "a focused action still honors an attached result name");
            check(await Anchors("DELETE FROM t WHERE id = 1; SELECT 2") is
                    [{ Kind: "delete", VerifiedRead: false }, { Kind: "select", VerifiedRead: true, Span.Start: 28 }] &&
                await Anchors("SELECT a FROM v") is [{ Kind: "select", VerifiedRead: false }] &&
                await Anchors("WITH x AS (SELECT 1 AS a) SELECT a FROM x") is [{ Kind: "select", VerifiedRead: false, Span.Start: 0 }],
                "one top-level action per statement and no unverified source is a proved read");
            check(await Anchors("SELECT 1;SELECT 2;") is
                [{ Span.Start: 0, Span.End: 9, VerifiedRead: true }, { Span.Start: 9, Span.End: 18, VerifiedRead: true }],
                "ordinary Run actions preserve adjacent statement and trailing semicolon boundaries");
            const string marked = "SELECT 1;\n-- #Name=\"Example\"\nSELECT 2;\nSELECT 3";
            check(await Anchors(marked) is [{ Span.Start: 0 }, { Span.Start: var unmarkedStart }] &&
                unmarkedStart == marked.LastIndexOf("SELECT", StringComparison.Ordinal) &&
                await Anchors("/* #Name=\"One\" */ SELECT 42") is null &&
                await Anchors("-- #Name=\"Detached\"\n\nSELECT 42") is [{ VerifiedRead: true }] &&
                await Anchors("SELECT 1; -- #Name=\"Trailing\"\nSELECT 2") is [_, _] &&
                await Anchors("SELECT '#Name=\"Text\"'") is [{ VerifiedRead: true }],
                "skip only a statement whose executable range includes an attached result name");
            const string withStar = "WITH c AS (SELECT 1 AS x) SELECT p.x, p.* FROM c p";
            var combined = await Actions(withStar, ["run", "starPreview", "outputType", "lineage", "trace"]);
            check(combined.Executions is [{ Kind: "select", VerifiedRead: false, Span.Start: 0 }] &&
                combined.Items.Any(i => i is { Kind: "star", Source: not null }) &&
                combined.Items.Any(i => i is { Kind: "output", Type.Value: not null, Origin: ["c", "x"] } &&
                    combined.Edges.Any(e => e.To == i.Id && e.Kind == "contributes")),
                "Run has one outer anchor and keeps wildcard, inferred type and lineage facts for the CTE");
            if (provider == Providers.SqlServer)
            {
                check(await Anchors("USE Two;\nGO\nDELETE FROM t") is null &&
                    await Anchors("USE Two; SELECT 2") is null &&
                    await Anchors("SET NOCOUNT ON; SELECT 2") is null &&
                    await Anchors("IF 1 = 1 SELECT 2") is null &&
                    await Anchors("SELECT 1 AS a INTO t") is null &&
                    await Anchors("WITH x AS (SELECT 1 AS a) DELETE FROM t") is [{ Kind: "delete", VerifiedRead: false }],
                    "never promote batch, SET, conditional or SELECT INTO execution and name the WITH consumer");
                string[] both = ["run", "describeSchema"];
                check(await Actions("SELECT a FROM dbo.T", both) is
                    { IsIncomplete: false, Items: [{ DescribeCandidate: true }, { Ordinal: 1 }], Executions: [{ VerifiedRead: false }] } &&
                    await Actions("DECLARE @n int=1; SELECT @n", both) is
                    { Items: [{ DescribeCandidate: true }, { Ordinal: 1 }], Executions: null } &&
                    await Actions("DELETE FROM t; SELECT 1", both) is
                    { Items.Count: 0, Executions: [{ Kind: "delete", VerifiedRead: false }, { Kind: "select", VerifiedRead: true }] } &&
                    await Actions("SELECT 1", both, new(0, 1)) is { Items.Count: 0, Executions: [{ VerifiedRead: true }] },
                    "Describe and Run are independent and eligibility for description never proves a read");
            }
            else
            {
                check(await Anchors("SELECT @input AS a") is [{ VerifiedRead: true }] &&
                    await Anchors("SELECT ? + 1 AS a") is [{ VerifiedRead: true }] &&
                    await Anchors("SELECT @@dataset_id") is not [{ VerifiedRead: true }],
                    "only user-bound parameter slots are candidates for scalar read verification");
                check(await Anchors("FROM sales.orders |> SELECT id") is [{ Kind: "select", VerifiedRead: false }],
                    "a GoogleSQL pipe query is a SELECT action but not a proved scalar read");
                check(await Anchors("SELECT dataset.fn(1)") is not [{ VerifiedRead: true }] &&
                    await Anchors("SELECT * FROM EXTERNAL_QUERY('c', 'SELECT 1')") is not [{ VerifiedRead: true }] &&
                    await Anchors("DECLARE a INT64 DEFAULT 1; SELECT a") is null,
                    "do not auto-approve remote or user functions or infer the effects of a DECLARE preamble");
                check(await Anchors("#Name=\"First\"\nSELECT 1") is null &&
                    await Anchors("SELECT @@dataset_id; SELECT @@dataset_project_id; SELECT '@@dataset_id'") is [{ VerifiedRead: true }],
                    "skip GoogleSQL result markers and direct dataset-default references without blocking literals");
            }
            var connected = Request(provider, id);
            check(await Invoke(connected) is QueryHintResult { AttachSequence: 0 } &&
                await Code(() => Invoke(connected with { Text = "SELECT y" })) == "STALE" &&
                await Code(() => Invoke(connected with { Context = new(provider) })) == "STALE",
                "same-version text and binding mismatches cannot replace an accepted hint document");
            await Invoke(new { connectionId = id }, "connections.disconnect");
            check(await Invoke(new { connected.DocumentId }, "language.close") is LanguageCloseResult { Closed: false } &&
                await Code(() => Invoke(connected)) == "NOT_CONNECTED", "disconnect closes the document and rejects its retired handle");
        }
        check(fake.Seen.Count == seen && fake.Unmatched.IsEmpty, "hint calls and teardown start no BigQuery requests");
    }

    private static async Task Adapters(Action<bool, string> check)
    {
        var budget = new IndexBudget(1 << 20);
        var index = new ConnectionIndex(budget);
        var db = new DatabaseIndex("One", ObjectTable.Of([new IndexedObject("table", "tables", "dbo", "T")]), 0, 0, 0);
        index.Put(db);
        var ds = new DatabaseIndex("varia-alpha", ObjectTable.Of([new IndexedObject("table", "tables", null, "T")]), 0, 0, 0) { Dataset = "sales" };
        using var changes = new IndexChangedNotifier(_ => true, () => 0);
        var invalidate = false;
        void Bind(QueryHintRequest request, QueryHintBuilder facts)
        {
            var sql = request.Context.ProviderId == Providers.SqlServer;
            var id = request.Context.ConnectionId!;
            changes.Attached(id, sql ? ["One"] : null, sql ? null : [("varia-alpha", "sales")]);
            if (invalidate) changes.Invalidated(id);
            facts.Add(new QueryHintItem(0, "scope", new(0, 8), ReturnsRows: true));
            facts.Add(new QueryHintItem(1, "expression", new(7, 8), Scope: 0));
            facts.Add(new QueryHintItem(2, "output", new(7, 8), Scope: 0, Ordinal: 1,
                Name: new("x", "syntax"), Type: new(new(sql ? "int" : "INT64"), "index"), Nullable: new(false, "inferred")));
            facts.Add(new QueryHintEdge("contributes", 1, 2, "syntax"));
            for (int i = 0; i < 18; i++)
                if (sql) facts.Cold("cold" + i);
                else facts.Cold("varia-alpha", "cold" + i);
        }
        var hints = new QueryHintService(ctx => ctx.ProviderId == Providers.SqlServer ? "One" : "varia-alpha", changes,
            _ => new IndexLookup(index, budget, false, new LookupLedger().Snapshot()),
            (_, billing) => new BigQueryLookup(billing, [], [ds], null, [], false, true, budget),
            (request, target, lookup, facts, _) =>
            {
                lookup!.LeaseDatabase(target!, IndexLedgerTier.Names);
                if (!db.Leased(IndexLedgerTier.Names)) throw new Exception("SQL hot tier not leased.");
                Bind(request, facts);
            },
            (request, target, lookup, facts, _) =>
            {
                lookup!.LeaseDataset(lookup.Dataset(target!, "sales"), IndexLedgerTier.Names);
                if (!ds.Leased(IndexLedgerTier.Names)) throw new Exception("BigQuery hot tier not leased.");
                Bind(request, facts);
            });
        using var broker = new LanguageServiceBroker([], hints);
        foreach (var provider in new[] { Providers.SqlServer, Providers.BigQuery })
        {
            var request = Request(provider, Id());
            invalidate = false;
            var result = await broker.QueryHintsAsync(request, default);
            check(result is { AttachSequence: 0, IsIncomplete: true, ColdDatabases.Count: 16, ColdCount: 18, ColdTruncated: true,
                Reasons: ["incompleteMetadata"], Items.Count: 3, Edges.Count: 1 } && result.Provider == provider &&
                result.ColdDatabases[0] == (provider == Providers.SqlServer ? "cold0" : "varia-alpha.cold0") &&
                changes.Sequence(request.Context.ConnectionId!) == 1,
                "both adapters preserve test facts, pre-snapshot sequence and bounded cold units");
            invalidate = true;
            check(await Code(() => broker.QueryHintsAsync(request, default)) == "STALE" &&
                !db.Leased(IndexLedgerTier.Names) && !ds.Leased(IndexLedgerTier.Names),
                "concurrent invalidation discards the result and releases every lease");
        }
        index.Dispose();
    }

    private static async Task Cancellation(Action<bool, string> check)
    {
        using var changes = new IndexChangedNotifier(_ => true);
        using var release = new ManualResetEventSlim();
        var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        int lookups = 0;
        var hints = new QueryHintService(_ => null, changes, _ => { Interlocked.Increment(ref lookups); return null; },
            (_, _) => throw new Exception("Unexpected lookup."), (_, _, _, _, _) =>
            {
                started.SetResult();
                if (!release.Wait(Limit)) throw new TimeoutException();
            });
        using var broker = new LanguageServiceBroker([new TsqlLanguageService()], hints);
        using var cancel = new CancellationTokenSource();
        var request = Request();
        try
        {
            var running = broker.QueryHintsAsync(request, default);
            await started.Task.WaitAsync(Limit);
            var queued = broker.QueryHintsAsync(Request("sqlserver", Id()), cancel.Token);
            cancel.Cancel();
            check(await Code(() => queued) == "CANCELLED" && await Code(() => broker.QueryHintsAsync(Request(), cancel.Token)) == "CANCELLED",
                "caller cancellation settles a queued hint immediately and suppresses pre-cancelled work");
            var foreground = new LanguageRequest(request.DocumentId, request.Version, request.Text, request.Context, new(0, 8));
            await broker.CompleteAsync(foreground, default).WaitAsync(Limit);
            check(await Code(() => running) == "STALE", "foreground completion overtakes an uninterruptible background parse");
            for (int i = 0; i < 20; i++)
                check(await Code(() => broker.QueryHintsAsync(Request(i % 2 == 0 ? "sqlserver" : "bigquery"), default)) == "BUSY",
                    "a cancellation storm cannot retain more than two running and queued hint requests");
        }
        finally { release.Set(); }
        await TsqlScopeReader.RunOnBackgroundParseThreadAsync(() => true, default).WaitAsync(Limit);
        check(lookups == 0, "a queued cancelled parse never acquires an index snapshot or lease");

        var waiting = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var resume = new TaskCompletionSource<IndexLookup?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var sql = new TsqlLanguageService(waitForLookup: (_, _, token) =>
        {
            waiting.SetResult();
            return resume.Task.WaitAsync(token);
        });
        using (var owner = new LanguageServiceBroker([sql], new QueryHintService(_ => null, changes, _ => null, (_, _) => throw new Exception())))
        {
            var first = Request("sqlserver", Id()) with { Text = "SELECT * FROM dbo.Peop" };
            var foreground = owner.CompleteAsync(new(first.DocumentId, 1, first.Text, first.Context, new(0, first.Text.Length)), default);
            await waiting.Task.WaitAsync(Limit);
            try
            {
                check(await Code(() => owner.QueryHintsAsync(first with { Version = 2 }, default)) == "STALE",
                    "a hint cannot claim a newer version while foreground completion waits in its prepass");
            }
            finally { resume.SetResult(null); }
            await foreground.WaitAsync(Limit);
        }

        foreach (var mode in new[] { "close", "reset", "suspend", "disconnect", "dispose" })
        {
            var entered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var drained = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var service = new QueryHintService(_ => "varia-alpha", changes, _ => null,
                (_, billing) => new(billing, [], [], null, [], false, false, new IndexBudget(1 << 20)), bigQuery: (_, _, _, _, token) =>
            {
                using var released = new ManualResetEventSlim();
                using var signal = token.Register(released.Set);
                entered.SetResult();
                try
                {
                    if (!released.Wait(Limit)) throw new TimeoutException();
                }
                finally { drained.SetResult(); }
            });
            using var owner = new LanguageServiceBroker([], service);
            var active = Request("bigquery", Id());
            var pending = owner.QueryHintsAsync(active, default);
            await entered.Task.WaitAsync(Limit);
            using var suspension = mode == "suspend" ? owner.Suspend() : null;
            if (mode == "close") await owner.CloseAsync(active.DocumentId, default);
            if (mode == "disconnect") await owner.ForgetConnectionAsync(active.Context.ConnectionId!);
            if (mode == "reset") owner.Reset();
            if (mode == "dispose") owner.Dispose();
            var code = await Code(() => pending);
            await drained.Task.WaitAsync(Limit);
            check(code == (mode == "suspend" ? "BUSY" : "STALE"),
                "BigQuery teardown discards a late background response on " + mode);
        }
    }

    private static async Task ResetDuringCancellation(Action<bool, string> check)
    {
        // Reset marks all bindings under the broker lock, but delivers cancellation outside it. Stall the
        // first callback, then let the other worker finish before its own token can be signalled.
        var bothStarted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var cancelling = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var bothDrained = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var resume = new ManualResetEventSlim();
        using var finish = new ManualResetEventSlim();
        int started = 0, drained = 0;
        using var changes = new IndexChangedNotifier(_ => true);
        var service = new QueryHintService(_ => null, changes, _ => null, (_, _) => throw new Exception(),
            bigQuery: (request, _, _, _, token) =>
            {
                try
                {
                    using var signal = token.Register(() =>
                    {
                        cancelling.TrySetResult(request.DocumentId);
                        if (!resume.Wait(Limit)) throw new TimeoutException();
                    });
                    if (Interlocked.Increment(ref started) == 2) bothStarted.SetResult();
                    if (!finish.Wait(Limit)) throw new TimeoutException();
                }
                finally { if (Interlocked.Increment(ref drained) == 2) bothDrained.SetResult(); }
            });
        using var broker = new LanguageServiceBroker([], service);
        var work = new[] { Request("bigquery"), Request("bigquery") }
            .ToDictionary(request => request.DocumentId, request => broker.QueryHintsAsync(request, default));
        await bothStarted.Task.WaitAsync(Limit);
        var reset = Task.Run(broker.Reset);
        try
        {
            var blocked = await cancelling.Task.WaitAsync(Limit);
            finish.Set();
            check(await Code(() => work.Single(entry => entry.Key != blocked).Value) == "STALE",
                "an unsignalled worker cannot publish a successful result after the broker was reset");
        }
        finally
        {
            finish.Set();
            resume.Set();
            await reset.WaitAsync(Limit);
            await bothDrained.Task.WaitAsync(Limit);
            foreach (var pending in work.Values) await Code(() => pending);
        }
    }

    private static void ProjectionTypes(Action<bool, string> check, string provider)
    {
        var request = Request(provider) with { Text = "SELECT * FROM t", Focus = null, Families = ["narrowing"] };
        string[] path = ["varia-project", "s", "t"], columns = ["a", "b", "c"];
        QueryHintType?[] types = provider == Providers.BigQuery
            ? [new("STRING"), null, new("NUMERIC")]
            : [new("nvarchar", new(8, "utf16"), Collation: "Latin1_General_100_BIN2"), null, new("decimal", Precision: 8, Scale: 2)];
        void Reject(string family, QueryHintType?[] invalid)
        {
            var facts = new QueryHintBuilder(request with { Families = [family] }, 0);
            try { facts.Project(new(path, columns, DataTypes: invalid)); check(false, "invalid wildcard type proof escaped"); }
            catch (RequestException ex) { check(ex.Code == "BACKEND_ERROR", "check projection type permissions, order and facets"); }
        }
        Reject("starPreview", types);
        Reject("narrowing", types[..2]);
        if (provider == Providers.BigQuery)
        {
            foreach (var name in new[] { "INT64", "NUMERIC", "BIGNUMERIC", "FLOAT64", "STRING", "BYTES" })
                check(new QueryHintBuilder(request with { Families = ["implicitConversion"] }, 0)
                    .Project(new(path, ["a"], DataTypes: [new(name)])), "canonical BigQuery scalar projection");
            foreach (var invalid in new QueryHintType[]
            {
                new("int"), new("int64"), new("INTEGER"), new("BOOL"), new("ARRAY<STRING>"),
                new("STRING", new(8, "characters")), new("BYTES", new(8, "bytes")), new("STRING", Collation: "und_ci"),
                new("NUMERIC", Precision: 8), new("NUMERIC", Scale: 0), new("BIGNUMERIC", Precision: 8, Scale: 2)
            }) Reject("implicitConversion", [null, invalid, null]);
        }
        else
        {
            Reject("implicitConversion", [null, new("nvarchar", new(8, "bytes")), null]);
            Reject("narrowing", [null, new("INT64"), null]);
        }

        var inspection = new QueryHintItem(1, "source", new(14, 15), Scope: 0, Name: new("t", "index"),
            Usage: "read", Object: new(path, "table"));
        foreach (var mixed in new[] { inspection with { Path = path }, inspection with { Local = true } })
        {
            var facts = new QueryHintBuilder(request with { Families = ["narrowing", "objectPeek"] }, 0);
            facts.Add(new QueryHintItem(0, "scope", new(0, request.Text.Length)));
            try { facts.Add(mixed); check(false, "a wildcard source claimed a second inspection identity"); }
            catch (RequestException ex) { check(ex.Code == "BACKEND_ERROR", "keep wildcard and inspected sources separate"); }
        }

        QueryHintResult Filled(int extra, bool inspect = false)
        {
            var facts = new QueryHintBuilder(inspect ? request with { Families = ["narrowing", "objectPeek"] } : request, 0);
            facts.Project(new(path, columns, DataTypes: types));
            facts.Add(new QueryHintItem(0, "scope", new(0, request.Text.Length)));
            facts.Add(new QueryHintItem(1, "star", new(7, 8), Scope: 0, Source: 2));
            facts.Add(new QueryHintItem(2, "source", new(14, 15), Scope: 0, Path: path));
            // Each ASCII path component counts twice (projection + source), each column once.
            var remaining = QueryHintBuilder.MaxMetadataBytes + extra - 2 * path.Sum(part => part.Length) - columns.Length -
                JsonSerializer.SerializeToUtf8Bytes(types, Wire).Length;
            if (inspect)
            {
                facts.Add(new QueryHintItem(3, "source", new(14, 15), Scope: 0, Name: new("t", "index"), Usage: "read",
                    Object: new(path, "table", Alias: "x")));
                remaining -= path.Sum(part => part.Length) + 2; // object path, name and alias
            }
            for (var i = inspect ? 4 : 3; remaining > 0; i++, remaining -= 1024)
                facts.Add(new QueryHintItem(i, "source", new(14, 15), Scope: 0,
                    Name: new(new string('a', Math.Min(remaining, 1024)), "syntax")));
            return facts.Build();
        }
        check(Filled(0) is { Projections: [{ DataTypes: [not null, null, not null] }] } &&
            Filled(1) is { Projections: null, Items.Count: 0, Reasons: ["budget"] },
            "canonical type arrays include null placeholders and punctuation in the shared byte limit");
        check(Filled(0, inspect: true) is { Projections.Count: 1 } &&
            Filled(1, inspect: true) is { Projections: null, Items.Count: 0, Reasons: ["budget"] },
            "object inspection and typed wildcard metadata must fit together or the entire answer is suppressed");
    }

    private static void Bounds(Action<bool, string> check)
    {
        var request = Request();
        QueryHintBuilder NewFacts()
        {
            var facts = new QueryHintBuilder(request, null);
            facts.Add(new QueryHintItem(0, "scope", new(0, 8)));
            return facts;
        }
        var items = NewFacts();
        for (int i = 1; i <= 2_000; i++) items.Add(new QueryHintItem(i, "expression", new(7, 8), Scope: 0));
        const string sqlWithCte = "WITH c AS (SELECT 1 AS x) SELECT t.* FROM c CROSS JOIN t";
        var statement = new QueryHintSpan(0, sqlWithCte.Length);
        var definition = new QueryHintSpan(5, sqlWithCte.IndexOf(')') + 1);
        var star = new QueryHintSpan(sqlWithCte.IndexOf("t.*", StringComparison.Ordinal), sqlWithCte.IndexOf('*') + 1);
        var withRun = new QueryHintBuilder(Request(Providers.SqlServer, Id()) with
            { Families = ["run", "starCount", "ctePreview"], Focus = null, Text = sqlWithCte }, 0);
        withRun.RunAnchor(new(statement, "select", false));
        withRun.Preview(new("c", new(5, 6), definition, statement, [definition], false));
        withRun.Project(new(["d", "dbo", "t"], ["x"]));
        withRun.Add(new QueryHintItem(0, "scope", statement));
        withRun.Add(new QueryHintItem(1, "star", star, Scope: 0, Source: 2));
        withRun.Add(new QueryHintItem(2, "source", new(statement.End - 1, statement.End), Scope: 0, Path: ["d", "dbo", "t"]));
        for (int i = 3; i < QueryHintBuilder.MaxItems - 2; i++)
            withRun.Add(new QueryHintItem(i, "expression", new(7, 8), Scope: 0));
        check(withRun.Build() is { Executions.Count: 1, CtePreviews.Count: 1, Projections.Count: 1 } &&
            withRun.Add(new QueryHintItem(QueryHintBuilder.MaxItems - 2, "expression", new(7, 8), Scope: 0)) &&
            withRun.Build() is { Items.Count: 0, Executions: null, CtePreviews: null, Projections: null, Reasons: ["budget"] },
            "Run, CTE previews and local facts share the item limit and discard all actions and wildcard metadata together");
        var edges = NewFacts();
        for (int i = 1; i <= 65; i++) edges.Add(new QueryHintItem(i, "expression", new(7, 8), Scope: 0));
        for (int i = 1; i <= 65; i++)
            for (int j = 1; j <= 65; j++)
                if (i != j) edges.Add(new QueryHintEdge("contributes", i, j, "syntax"));
        var metadata = NewFacts();
        var name = new string('界', 1024);
        for (int i = 1; i <= 86; i++) metadata.Add(new QueryHintItem(i, "source", new(7, 8), Scope: 0, Name: new(name, "syntax")));
        var conversions = new QueryHintBuilder(request with { Families = ["narrowing"] }, null);
        conversions.Add(new QueryHintItem(0, "scope", new(0, 8)));
        for (int i = 1; i <= 360; i++)
            conversions.Add(new QueryHintItem(i, "conversion", new(7, 8), Scope: 0, Conversion: new(
                new("varchar", new(80, "bytes"), Collation: name[..128]), new("nvarchar", new(32, "utf16"), Collation: name[..128]),
                "write", true, false)));
        check(new[] { items, edges, metadata, conversions }.All(f => f.Build() is { Items.Count: 0, Edges.Count: 0, Reasons: ["budget"], IsIncomplete: true }),
            "item, edge and UTF-8 metadata budgets drop whole graphs");
        foreach (var provider in new[] { Providers.SqlServer, Providers.BigQuery })
        {
            foreach (var family in new[] { "implicitConversion", "narrowing", "outputType" })
            {
                foreach (var evidence in new[] { "syntax", "index" })
                {
                    const string sql = "INSERT t SELECT 1";
                    var query = Request(provider) with { Text = sql, Focus = null, Families = [family] };
                    var route = new QueryHintBuilder(query, evidence == "index" ? 0 : null);
                    route.Add(new QueryHintItem(0, "scope", new(0, sql.Length), Destination: ["t"]));
                    var allowed = family != "outputType" && (provider == Providers.SqlServer || evidence == "syntax");
                    try
                    {
                        route.Add(new QueryHintItem(1, "target", new(7, 8), Scope: 0, Ordinal: 1, Name: new("id", evidence), Implicit: true));
                        check(allowed, "only SQL Server can prove implicit target order from an index, and only for a relevant family");
                    }
                    catch (RequestException ex)
                    {
                        check(!allowed && ex.Code == "BACKEND_ERROR", "declared destinations work for either conversion family in both dialects");
                    }
                }
            }
        }
        var preview = new QueryHintBuilder(request with { Families = ["starPreview"] }, 0);
        var labels = Enumerable.Range(0, 100).Select(i => "col" + i).ToArray();
        check(!preview.Project(new(["db", "dbo", "t"], labels, [.. Enumerable.Repeat(name, labels.Length)])) &&
            preview.Build() is { Projections: null, Reasons: ["budget"] }, "star preview types count against the UTF-8 metadata budget");
        var count = new QueryHintBuilder(request with { Families = ["starCount"] }, 0);
        var many = Enumerable.Range(0, QueryHintBuilder.MaxItems).Select(i => "col" + i).ToArray();
        check(count.Project(new(["db", "dbo", "T"], many)) && !count.Project(new(["db", "dbo", "t"], ["extra"])) &&
            count.Build() is { Projections: null, Reasons: ["budget"] }, "projection limits are cumulative across exact paths");
        foreach (var provider in new[] { Providers.SqlServer, Providers.BigQuery })
            foreach (var family in new[] { "insertTarget", "trace", "lineage" })
                foreach (var evidence in new[] { "syntax", "index" })
                {
                    const string sql = "INSERT t VALUES (1)";
                    var route = new QueryHintBuilder(Request(provider) with { Text = sql, Families = [family] }, 0);
                    route.Add(new QueryHintItem(0, "scope", new(0, sql.Length), Destination: ["t"]));
                    var accepted = false;
                    try
                    {
                        accepted = route.Add(new QueryHintItem(1, "target", new(7, 8), Scope: 0,
                            Ordinal: 1, Name: new("id", evidence), Implicit: true));
                    }
                    catch (RequestException ex) when (ex.Code == "BACKEND_ERROR") { }
                    check(accepted == (family != "lineage" && (provider == Providers.SqlServer || evidence == "syntax")),
                        "implicit targets require mapping demand and provider-specific evidence");
                }
        var review = new QueryHintBuilder(request with { Families = ["starPreview", "argument"] }, 0);
        review.Add(new QueryHintItem(0, "scope", new(0, 8)));
        for (var i = 1; i <= 85; i++)
            review.Add(new QueryHintItem(i, "argument", new(7, 8), Scope: 0, Argument: new("builtIn", name, true, false)));
        check(!review.Project(new(["db", "dbo", "T"], ["n"], [name])) &&
            review.Build() is { Items.Count: 0, Projections: null, Reasons: ["budget"] },
            "argument labels and wildcard metadata share one UTF-8 budget");
        var orphan = new QueryHintBuilder(request with { Families = ["starAction"] }, 0);
        orphan.Project(new(["db", "schema", "T"], ["x"]));
        try { orphan.Build(); check(false, "unreferenced projection escaped"); }
        catch (RequestException ex) { check(ex.Code == "BACKEND_ERROR", "only a linked star may carry a complete projection"); }
        var conflicting = new QueryHintBuilder(request with { Families = ["trace"] }, 0);
        conflicting.Add(new QueryHintItem(0, "scope", new(0, 8), DeclarationKind: "cte", Declaration: "x", Identifier: new(7, 8)));
        try
        {
            conflicting.Add(new QueryHintItem(1, "source", new(7, 8), Scope: 0, Path: ["db", "dbo", "x"], DefinitionId: 0));
            check(false, "a local definition claimed an indexed wildcard path");
        }
        catch (RequestException ex) { check(ex.Code == "BACKEND_ERROR", "local and indexed source identities are mutually exclusive"); }
        var links = NewFacts();
        int[] inputs = [.. Enumerable.Range(1, QueryHintBuilder.MaxStarSources)];
        foreach (var id in inputs) links.Add(new QueryHintItem(id, "source", new(7, 8), Scope: 0, Local: true));
        for (int i = 0; i <= QueryHintBuilder.MaxEdges / inputs.Length; i++)
            links.Add(new QueryHintItem(inputs.Length + i + 1, "star", new(7, 8), Scope: 0, Sources: inputs));
        check(links.Build() is { Items.Count: 0, Reasons: ["budget"] },
            "many stars sharing a small set of sources cannot bypass the reference budget");
        foreach (var addStar in new[] { true, false })
        {
            var combined = NewFacts();
            foreach (var id in inputs) combined.Add(new QueryHintItem(id, "source", new(7, 8), Scope: 0, Local: true));
            var target = inputs.Length + 1;
            combined.Add(new QueryHintItem(target, "output", new(7, 8), Scope: 0));
            var full = QueryHintBuilder.MaxEdges / inputs.Length;
            for (var i = 1; i <= full; i++)
                combined.Add(new QueryHintItem(target + i, "star", new(7, 8), Scope: 0, Sources: inputs));
            var rest = QueryHintBuilder.MaxEdges % inputs.Length;
            for (var i = 1; i <= rest; i++) combined.Add(new QueryHintEdge("contributes", i, target, "syntax"));
            check(combined.Build() is { Items.Count: > 0 } exactGraph && exactGraph.Edges.Count == rest,
                "exact combined source and trace budget is available");
            var accepted = addStar
                ? combined.Add(new QueryHintItem(target + full + 1, "star", new(7, 8), Scope: 0, Source: 1))
                : combined.Add(new QueryHintEdge("contributes", rest + 1, target, "syntax"));
            check(!accepted && combined.Build() is { Items.Count: 0, Edges.Count: 0, Reasons: ["budget"] },
                "one extra wildcard reference or trace edge drops the entire graph");
        }
        var typedColumn = new QueryHintItem(2, "expression", new(7, 8), Scope: 0, Name: new("x", "syntax"),
            Form: "column", Type: new(new("INT64"), "inferred"));
        bool AcceptsColumn(QueryHintItem column, string family = "narrowing", int references = 1)
        {
            var builder = new QueryHintBuilder(Request(Providers.BigQuery) with { Families = [family] }, null);
            try
            {
                builder.Add(new QueryHintItem(0, "scope", new(0, 8)));
                builder.Add(new QueryHintItem(1, "source", new(7, 8), Scope: 0, Local: true));
                builder.Add(column);
                for (var i = 0; i < references; i++)
                    builder.Add(new QueryHintItem(3 + i, "star", new(7, 8), Scope: 0, Source: 1, Replacements: [2]));
                return builder.Build().Items.Count == 3 + references;
            }
            catch (RequestException error) when (error.Code == "BACKEND_ERROR") { return false; }
        }
        check(AcceptsColumn(typedColumn) && AcceptsColumn(typedColumn, "implicitConversion") &&
            !AcceptsColumn(typedColumn, "trace") && !AcceptsColumn(typedColumn, references: 0) &&
            !AcceptsColumn(typedColumn, references: 2) && !AcceptsColumn(typedColumn with { Form = "literal" }) &&
            !AcceptsColumn(typedColumn with { Type = null }) && !AcceptsColumn(typedColumn with { SourceFree = true }),
            "only one BigQuery star can own a typed column replacement requested for conversion hints");
        var replaced = new QueryHintBuilder(Request(Providers.BigQuery) with { Families = ["trace", "argument"] }, null);
        replaced.Add(new QueryHintItem(0, "scope", new(0, 8)));
        replaced.Add(new QueryHintItem(1, "source", new(7, 8), Scope: 0, Local: true));
        replaced.Add(new QueryHintItem(2, "argument", new(7, 8), Scope: 0, Argument: new("builtIn", "text", true, false)));
        int[] expressions = [.. Enumerable.Range(3, 63)];
        foreach (var expr in expressions)
            replaced.Add(new QueryHintItem(expr, "expression", new(7, 8), Scope: 0, Name: new("x" + expr, "syntax")));
        var used = expressions.Length + 1;
        for (var i = 0; i < QueryHintBuilder.MaxEdges / used; i++)
            replaced.Add(new QueryHintItem(100 + i, "star", new(7, 8), Scope: 0, Source: 1, Replacements: expressions));
        var remainder = QueryHintBuilder.MaxEdges % used;
        foreach (var expr in expressions.Take(remainder)) replaced.Add(new QueryHintEdge("contributes", 1, expr, "syntax"));
        check(replaced.Build().Edges.Count == remainder &&
            !replaced.Add(new QueryHintEdge("contributes", 1, expressions[remainder], "syntax")) &&
            replaced.Build() is { Items.Count: 0, Reasons: ["budget"] },
            "replacement expressions, source IDs and ordinary edges still share the limit with argument sites present");

        const string ordered = "SELECT 7 AS a ORDER BY 1";
        var orderedFacts = new QueryHintBuilder(request with { Text = ordered, Families = ["ordinal"] }, null);
        orderedFacts.Add(new QueryHintItem(0, "scope", new(0, ordered.Length), ReturnsRows: true));
        orderedFacts.Add(new QueryHintItem(1, "output", new(7, 8), Scope: 0, Ordinal: 1, Name: new("a", "syntax")));
        var site = new QueryHintItem(2, "ordinal", new(ordered.Length - 1, ordered.Length), Scope: 0, Output: 1, Clause: "orderBy");
        try { orderedFacts.Add(site with { Name = new("b", "syntax") }); check(false, "ordinary SELECT accepted a local rename"); }
        catch (RequestException ex) { check(ex.Code == "BACKEND_ERROR", "only renamed declarations have a separate ordinal name"); }
        check(orderedFacts.Add(site), "the same ordinal is valid without a local rename");

        foreach (var invalid in new QueryHintItem[]
        {
            new(1, "source", new(7, 8), Scope: 0, Name: new("a\u202eb", "syntax")),
            new(1, "source", new(7, 8), Scope: 0, Name: new("x", "index")),
            new(1, "output", new(7, 8), Scope: 0, Ordinal: 1, Type: new(new("int"), "observed")),
            new(1, "scope", new(0, 8), ReturnsRows: true, DescribeCandidate: true),
            new(1, "output", new(7, 8), Scope: 0, DescribeCandidate: true),
            new(1, "output", new(7, 8), Scope: 0, Form: "unknown"),
            new(1, "output", new(7, 8), Scope: 0, Form: "column", Computation: "window"),
            new(1, "output", new(7, 8), Scope: 0, Form: "column", NullExtended: true),
            new(1, "output", new(7, 8), Scope: 0, SetType: new(new("int"), "inferred")),
            new(1, "conversion", new(7, 8), Scope: 0),
            new(1, "conversion", new(7, 8), Scope: 0, Conversion: new(new("int"), new("bigint"), "expression", false, false)),
            new(1, "output", new(7, 8), Scope: 0, Form: "literal", AliasEnd: 9),
            new(1, "output", new(7, 8), Scope: 0, Form: "column", AliasEnd: 7),
            new(1, "ordinal", new(7, 8), Scope: 0, Output: 2, Clause: "orderBy"),
            new(1, "source", new(7, 8), Scope: 0, Output: 2, Clause: "orderBy"),
            new(1, "source", new(7, 8), Scope: 0, Path: ["db", "dbo", "t"]),
            new(1, "star", new(7, 8), Scope: 0, Sources: [1, 1]),
            new(1, "star", new(7, 8), Scope: 0, Source: 1, Sources: [1, 2]),
            new(1, "output", new(7, 8), Scope: 0, Local: true),
            new(1, "output", new(7, 9), Scope: 0), new(1, "expression", new(7, 8), Scope: 9)
        })
        {
            try { NewFacts().Add(invalid); check(false, "unsafe hint escaped"); }
            catch (RequestException ex) { check(ex.Code == "BACKEND_ERROR", "unsafe hint labels, evidence, spans and scopes fail closed"); }
        }

        var host = new ProtocolHost(Stream.Null, Stream.Null, () => throw new InvalidOperationException(), Wire);
        var result = NewFacts().Build();
        var max = ((IBoundedResponse)result).MaxFrameBytes;
        byte[] Frame(int size) => host.Result(1, result with { Reasons = [new string('x', size)] });
        var exact = max - (Frame(70_000).Length - 70_000);
        var oversized = Frame(exact + 1);
        check(Frame(exact).Length == max && oversized.Length < 256 &&
            JsonBridge.ParseControl(oversized.AsSpan(FrameHeader.Size)).GetProperty("result").GetProperty("reasons")[0].GetString() == "budget" &&
            host.Result(1, new { value = new string('x', max) }).Length > max,
            "the 1 MiB hint limit counts both frame header and result wrapper without changing unrelated RPCs");
    }
}
