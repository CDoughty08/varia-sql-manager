using System.Globalization;
using System.Text.Json;
using Varia.Backend.Actions;
using Varia.Backend.Protocol;
using Varia.Backend.QueryStore;

namespace Varia.Backend.Tests;

/// <summary>Live Query Store Dashboard checks (QOL-18).
/// Read-only: missing database returns DATABASE_UNAVAILABLE.
/// With VARIA_TEST_SQL_SCRATCH=1, in a marked VariaScratch_..._qs database with Query Store enabled:
/// exercises overview, all 4 ranked views (regressed, topResource, tracked, forcedPlans) including last-interval and
/// waitTime on SQL 2017+, detail, planXml, and ActionService script/execute for force, unforce, and remove plan.</summary>
internal static class QueryStoreLiveChecks
{
    private sealed class Client(SqlService service, string connectionId, JsonSerializerOptions json)
    {
        public async Task<T> Call<T>(string method, object args) =>
            (T)await service.DispatchAsync(method, JsonSerializer.SerializeToElement(args, json), json);

        public Task<QueryStoreQueryResult> Query(QueryStoreQueryArgs args) =>
            Call<QueryStoreQueryResult>("queryStore.query", args);

        public Task<ActionScriptResult> Script(string action, string database, long queryId, long planId) =>
            Call<ActionScriptResult>("actions.script", new ActionArgs(action, connectionId, Guid.NewGuid().ToString(),
                new ObjectRefDto("database", Name: database), QueryId: queryId, PlanId: planId));

        public Task<ActionExecuteResult> Execute(string action, string database, long queryId, long planId) =>
            Call<ActionExecuteResult>("actions.execute", new ActionArgs(action, connectionId, Guid.NewGuid().ToString(),
                new ObjectRefDto("database", Name: database), QueryId: queryId, PlanId: planId));
    }

    public static async Task RunAsync(Action<bool, string> check, SqlService service, ConnectionInfo info, JsonSerializerOptions json)
    {
        var client = new Client(service, info.Id, json);
        async Task<SqlRun> Sql(string text, string database = "master")
        {
            var id = Guid.NewGuid().ToString();
            try
            {
                var result = (QueryResult)await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                    new QueryArgs(info.Id, id, database, text, Guid.NewGuid().ToString(), 100_000, 300, StopOnError: true), json), json);
                return new(result.Status, result.Error?.Message, [.. result.ResultSets.Select(set => LiveResultChecks.RowsOf(service.Results, set))]);
            }
            finally { await service.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(id), json), json); }
        }

        var major = int.Parse((await Sql("SELECT CONVERT(int, SERVERPROPERTY('ProductMajorVersion'));")).Scalar!, CultureInfo.InvariantCulture);
        if (major < 13)
        {
            var unsupported = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), "master", "overview"));
            check(unsupported.Error?.Code == "NOT_SUPPORTED", "Query Store refuses SQL Server < 2016 as NOT_SUPPORTED");
            return;
        }

        var missing = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), "VariaMissing_" + Guid.NewGuid().ToString("N"), "overview"));
        check(missing.Error is { Code: "DATABASE_UNAVAILABLE" or "PERMISSION_DENIED" },
            "Query Store overview for a missing database fails cleanly without leaking SQL errors: " + missing.Error?.Code);

        if (Environment.GetEnvironmentVariable("VARIA_TEST_SQL_SCRATCH") != "1")
        {
            Console.WriteLine("Query Store scratch-database checks skipped. Set VARIA_TEST_SQL_SCRATCH=1 to run full Query Store read/write checks.");
            return;
        }

        await using var scratch = ScratchDatabase.Bare((text, database) => Sql(text, database));
        var db = await scratch.CreateQueryStoreAsync();

        var setup = await Sql(
            "ALTER DATABASE CURRENT SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = ALL, INTERVAL_LENGTH_MINUTES = 1);\n"
            + "CREATE TABLE dbo.QsItems (Id int NOT NULL PRIMARY KEY, Category int NOT NULL, Payload nvarchar(200) NOT NULL);\n"
            + "CREATE INDEX IX_QsItems_Category ON dbo.QsItems(Category);\n"
            + "INSERT dbo.QsItems (Id, Category, Payload) SELECT TOP (500) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) % 7, REPLICATE(N'x', 40) FROM sys.all_objects;\n",
            db);
        check(setup.Error is null, "Query Store scratch database setup succeeds: " + setup.Error);
        if (setup.Error is not null) return;

        // Execute a workload query a few times and flush Query Store buffers to disk.
        var workload = await Sql(
            "SELECT COUNT(*), MAX(Payload) FROM dbo.QsItems WHERE Category = 3;\n"
            + "SELECT COUNT(*), MAX(Payload) FROM dbo.QsItems WHERE Category = 3;\n"
            + "EXEC sys.sp_query_store_flush_db;",
            db);
        check(workload.Error is null, "Query Store workload and flush succeed: " + workload.Error);

        // 1. Overview
        var overview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        check(overview is { Error: null, Options.ActualState: 2, Capabilities.CanWrite: true, Summary.TotalQueries: >= 1 },
            "Query Store overview reports READ_WRITE, writable capabilities, and captured queries: " + overview.Error?.Message);

        // 2. All 4 ranked views + last-interval statistic + waitTime on SQL 2017+
        var rankedViews = new[] { "regressed", "topResource", "tracked", "forcedPlans" };
        var rankedFailures = new List<string>();
        QueryStoreRankedRowDto? sampleRow = null;
        foreach (var view in rankedViews)
        {
            var res = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                View: view, Window: "1h", Metric: "duration", Statistic: "avg", Top: 50));
            if (res.Error is not null) rankedFailures.Add($"{view}/duration/avg: {res.Error.Code} {res.Error.Message}");
            if (view == "topResource" && res.Rows is { Count: > 0 })
                sampleRow = res.Rows.FirstOrDefault(r => r.SqlPreview.Contains("QsItems", StringComparison.OrdinalIgnoreCase)) ?? res.Rows[0];

            var lastRes = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                View: view, Window: "1h", Metric: "cpuTime", Statistic: "last", Top: 50));
            if (lastRes.Error is not null) rankedFailures.Add($"{view}/cpuTime/last: {lastRes.Error.Code} {lastRes.Error.Message}");

            if (major >= 14)
            {
                var waitRes = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                    View: view, Window: "1h", Metric: "waitTime", Statistic: "total", Top: 50));
                if (waitRes.Error is not null) rankedFailures.Add($"{view}/waitTime/total: {waitRes.Error.Code} {waitRes.Error.Message}");
            }
        }
        check(rankedFailures.Count == 0 && sampleRow is not null,
            "Query Store ranked views execute cleanly across avg, last, and waitTime: " + string.Join("; ", rankedFailures));
        if (sampleRow is null) return;

        // 3. Detail & Plan XML
        var detail = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "detail",
            Window: "1h", Metric: "duration", Statistic: "avg", QueryId: sampleRow.QueryId));
        var planId = detail.Detail?.Plans.FirstOrDefault()?.PlanId ?? 0;
        check(detail is { Error: null, Detail.Plans.Count: >= 1 } && planId > 0,
            "Query Store detail returns SQL text, plans, and intervals: " + detail.Error?.Message);
        if (planId <= 0) return;

        var planXml = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "planXml",
            QueryId: sampleRow.QueryId, PlanId: planId));
        check(planXml is { Error: null, Plan.PlanXml.Length: > 0 } && planXml.Plan.PlanXml.Contains("ShowPlanXML", StringComparison.Ordinal),
            "Query Store planXml returns Showplan XML within byte limits: " + planXml.Error?.Message);

        // 4. ActionService single write path: Script + Execute for Force, Unforce, Remove
        var forceScript = await client.Script("queryStoreForcePlan", db, sampleRow.QueryId, planId);
        check(forceScript is { Error: null, Text: { } ft } && ft.Contains("sp_query_store_force_plan", StringComparison.Ordinal),
            "ActionService scripts queryStoreForcePlan cleanly: " + forceScript.Error?.Message);

        var forceExec = await client.Execute("queryStoreForcePlan", db, sampleRow.QueryId, planId);
        check(forceExec.Error is null && forceExec.Steps.All(s => s.Status == "done"),
            "ActionService executes sp_query_store_force_plan cleanly: " + forceExec.Error?.Message);

        var forcedList = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
            View: "forcedPlans", Window: "1h", Metric: "duration", Statistic: "avg", Top: 50));
        check(forcedList.Error is null && forcedList.Rows is { Count: >= 1 } && forcedList.Rows.Any(r => r.QueryId == sampleRow.QueryId && r.HasForcedPlan),
            "forcedPlans view reflects the forced plan immediately");

        var unforceExec = await client.Execute("queryStoreUnforcePlan", db, sampleRow.QueryId, planId);
        check(unforceExec.Error is null && unforceExec.Steps.All(s => s.Status == "done"),
            "ActionService executes sp_query_store_unforce_plan cleanly: " + unforceExec.Error?.Message);

        var removeExec = await client.Execute("queryStoreRemovePlan", db, sampleRow.QueryId, planId);
        check(removeExec.Error is null && removeExec.Steps.All(s => s.Status == "done"),
            "ActionService executes sp_query_store_remove_plan cleanly: " + removeExec.Error?.Message);
    }
}
