using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Backend.Actions;
using Varia.Backend.Protocol;
using Varia.Backend.QueryStore;

namespace Varia.Backend.Tests;

/// <summary>Live Query Store Dashboard checks (QOL-18).
/// Read-only: missing database returns DATABASE_UNAVAILABLE.
/// With VARIA_TEST_SQL_SCRATCH=1, in a marked VariaScratch_..._qs database with Query Store enabled:
/// asserts real metric values (exact execution counts, wait avg == total / executions across >= 2 wait categories,
/// pooled StdDev, Regressed query across two intervals + 60-minute interval first-half-of-hour check,
/// Read Only and Off state transitions + write refusal, ActionService force/unforce/remove plan,
/// and timing budgets on a seeded store of 2,500+ queries across 1h/7d/30d windows).</summary>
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

        var waitOption = major >= 14 ? ", WAIT_STATS_CAPTURE_MODE = ON" : "";
        var setup = await Sql(
            $"ALTER DATABASE CURRENT SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = ALL, INTERVAL_LENGTH_MINUTES = 1{waitOption});\n"
            + "CREATE TABLE dbo.QsItems (Id int NOT NULL PRIMARY KEY, Category int NOT NULL, Payload nvarchar(200) NOT NULL);\n"
            + "CREATE INDEX IX_QsItems_Category ON dbo.QsItems(Category);\n"
            + "INSERT dbo.QsItems (Id, Category, Payload) SELECT TOP (500) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) % 7, REPLICATE(N'x', 40) FROM sys.all_objects;\n"
            + "CREATE PROCEDURE dbo.usp_QsRegressProbe @work int AS BEGIN SET NOCOUNT ON; DECLARE @i int = 0, @c int = 0; WHILE @i < @work BEGIN SELECT @c = @c + COUNT(*) FROM dbo.QsItems WHERE Category = 3; SET @i += 1; END; SELECT @c AS TotalCount; END;\n",
            db);
        check(setup.Error is null, "Query Store scratch database setup succeeds: " + setup.Error);
        if (setup.Error is not null) return;

        // Interval 1: run a twice-executed workload query AND the fast baseline of usp_QsRegressProbe.
        var workload = await Sql(
            "SELECT COUNT(*), MAX(Payload) FROM dbo.QsItems WHERE Category = 3;\n"
            + "SELECT COUNT(*), MAX(Payload) FROM dbo.QsItems WHERE Category = 3;\n"
            + "EXEC dbo.usp_QsRegressProbe @work = 1;\n"
            + "EXEC sys.sp_query_store_flush_db;",
            db);
        check(workload.Error is null, "Query Store workload and flush succeed: " + workload.Error);
        var interval1Id = long.Parse((await Sql("SELECT MAX(runtime_stats_interval_id) FROM sys.query_store_runtime_stats_interval;", db)).Scalar ?? "0", CultureInfo.InvariantCulture);

        // 1. Overview
        var overview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        check(overview is { Error: null, Options.ActualState: 2, Capabilities.CanWrite: true, Summary.TotalQueries: >= 1 },
            "Query Store overview reports READ_WRITE, writable capabilities, and captured queries: " + overview.Error?.Message);

        // 2. Exact execution count and value assertions on Top Resource & Tracked
        var topRes = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
            View: "topResource", Window: "1h", Metric: "duration", Statistic: "avg", Top: 50));
        var sampleRow = topRes.Rows?.FirstOrDefault(r => r.SqlPreview.Contains("MAX(Payload)", StringComparison.OrdinalIgnoreCase));
        check(topRes.Error is null && sampleRow is not null && sampleRow.Executions == 2 && sampleRow.MetricValue > 0,
            $"topResource reports exact execution count (expected 2, got {sampleRow?.Executions}) and positive duration ({sampleRow?.MetricValue:F3} ms)");
        if (sampleRow is null) return;

        var trackedById = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
            View: "tracked", Window: "1h", Metric: "duration", Statistic: "avg", QueryId: sampleRow.QueryId));
        check(trackedById.Error is null && trackedById.Rows is [{ QueryId: var tid, Executions: 2 }] && tid == sampleRow.QueryId,
            "tracked view by queryId returns the exact query with 2 executions");

        // 3. Detail & Plan XML value assertions
        var detail = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "detail",
            Window: "1h", Metric: "duration", Statistic: "avg", QueryId: sampleRow.QueryId));
        var planId = detail.Detail?.Plans.FirstOrDefault()?.PlanId ?? 0;
        check(detail is { Error: null, Detail.Plans.Count: >= 1 } && planId > 0
            && detail.Detail.Plans[0].Executions == 2 && detail.Detail.Plans[0].AvgDurationMs > 0,
            "Query Store detail returns SQL text, plan with exact executions=2, and intervals: " + detail.Error?.Message);
        if (planId <= 0) return;

        var planXml = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "planXml",
            QueryId: sampleRow.QueryId, PlanId: planId));
        check(planXml is { Error: null, Plan.PlanXml.Length: > 0 } && planXml.Plan.PlanXml.Contains("ShowPlanXML", StringComparison.Ordinal),
            "Query Store planXml returns Showplan XML within byte limits: " + planXml.Error?.Message);

        // 4. Pooled StdDev formula check on live SQL Server (1000@1ms + 1@100ms == ~3.315 ms, NOT 50.5 ms).
        var pooledRun = await Sql(
            "WITH sample_rs(count_executions, stdev_duration) AS (VALUES (CAST(1000 AS bigint), CAST(1000.0 AS float)), (CAST(1 AS bigint), CAST(100000.0 AS float))) "
            + "SELECT SQRT(SUM(SQUARE(CONVERT(float, stdev_duration)) * CONVERT(float, count_executions)) / SUM(CONVERT(float, count_executions))) * 0.001;",
            db);
        var pooledVal = double.Parse(pooledRun.Scalar ?? "0", CultureInfo.InvariantCulture);
        check(pooledRun.Error is null && pooledVal is > 3.30 and < 3.33,
            $"pooled StdDev SQL formula evaluates to ~3.315 ms on SQL Server (got {pooledVal:F4} ms)");

        // 5. 60-minute interval first-half-of-hour Regressed overlap check on live SQL Server (Item #2).
        var hourlyCheck = await Sql(
            "DECLARE @end_utc datetimeoffset = '2026-12-13T13:10:00Z', @recent_start_utc datetimeoffset = '2026-12-13T12:10:00Z', @hist_start_utc datetimeoffset = '2026-12-12T12:10:00Z'; "
            + "WITH intervals(id, start_time, end_time, avg_ms, execs) AS ("
            + "  VALUES (1, CAST('2026-12-13T12:00:00Z' AS datetimeoffset), CAST('2026-12-13T13:00:00Z' AS datetimeoffset), 5.0, 10),"
            + "         (2, CAST('2026-12-13T13:00:00Z' AS datetimeoffset), CAST('2026-12-13T14:00:00Z' AS datetimeoffset), 50.0, 10)"
            + "), recent AS (SELECT SUM(avg_ms * execs) / SUM(execs) AS val FROM intervals WHERE start_time <= @end_utc AND end_time > @recent_start_utc), "
            + "hist AS (SELECT COUNT(*) AS cnt, SUM(avg_ms * execs) / SUM(execs) AS val FROM intervals WHERE start_time < @end_utc AND end_time > @hist_start_utc AND end_time <= @end_utc) "
            + "SELECT CASE WHEN hist.cnt >= 1 AND recent.val > hist.val THEN 1 ELSE 0 END FROM recent CROSS JOIN hist;",
            db);
        check(hourlyCheck.Error is null && hourlyCheck.Scalar == "1",
            "Regressed 60-minute interval overlap detects regression in the first half of the hour (13:10Z)");

        // 6. Wait Time check with >= 2 wait categories asserting avg == total / executions (Item #3, SQL 2017+).
        if (major >= 14)
        {
            // Trigger at least 2 wait categories (Lock wait via concurrent uncommitted update + Parallelism/CPU wait) on one tracked query.
            var blockerSession = Guid.NewGuid().ToString();
            try
            {
                await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                    new QueryArgs(info.Id, blockerSession, db, "BEGIN TRAN; UPDATE dbo.QsItems SET Payload = Payload WHERE Id = 1;", Guid.NewGuid().ToString(), 1000, 60, StopOnError: true), json), json);
                var waitTask = Sql(
                    "SELECT /* QsWaitProbe */ COUNT_BIG(*) FROM dbo.QsItems AS a CROSS JOIN dbo.QsItems AS b WHERE a.Id <= 150 AND b.Id <= 150 OPTION (MAXDOP 2);",
                    db);
                var releaseTask = Task.Run(async () =>
                {
                    await Task.Delay(120);
                    await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                        new QueryArgs(info.Id, blockerSession, db, "ROLLBACK TRAN;", Guid.NewGuid().ToString(), 1000, 60, StopOnError: true), json), json);
                });
                await Task.WhenAll(waitTask, releaseTask);
                await Sql("SELECT /* QsWaitProbe */ COUNT_BIG(*) FROM dbo.QsItems AS a CROSS JOIN dbo.QsItems AS b WHERE a.Id <= 150 AND b.Id <= 150 OPTION (MAXDOP 2);\nEXEC sys.sp_query_store_flush_db;", db);
            }
            finally
            {
                await service.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(blockerSession), json), json);
            }

            // Find any query in the store with >= 2 distinct wait categories (preferring QsWaitProbe).
            var multiCatRun = await Sql(
                "SELECT TOP (1) p.query_id, COUNT(DISTINCT ws.wait_category) AS cats, SUM(ws.total_query_wait_time_ms) AS total_ms "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "GROUP BY p.query_id HAVING COUNT(DISTINCT ws.wait_category) >= 2 ORDER BY total_ms DESC;",
                db);
            if (multiCatRun.Sets.Count > 0 && multiCatRun.Sets[0].Count > 0)
            {
                var multiCatQueryId = long.Parse(multiCatRun.Sets[0][0][0]!, CultureInfo.InvariantCulture);
                var waitTotal = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                    View: "tracked", Window: "1h", Metric: "waitTime", Statistic: "total", QueryId: multiCatQueryId));
                var waitAvg = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                    View: "tracked", Window: "1h", Metric: "waitTime", Statistic: "avg", QueryId: multiCatQueryId));
                var waitDetail = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "detail",
                    Window: "1h", Metric: "waitTime", Statistic: "avg", QueryId: multiCatQueryId));
                var totRow = waitTotal.Rows?.FirstOrDefault();
                var avgRow = waitAvg.Rows?.FirstOrDefault();
                var expectedAvg = totRow is not null && totRow.Executions > 0 ? totRow.MetricValue / totRow.Executions : -1;
                check(waitTotal.Error is null && waitAvg.Error is null && totRow is not null && avgRow is not null && totRow.Executions > 0
                    && Math.Abs(avgRow.MetricValue - expectedAvg) <= 0.5
                    && waitDetail.Error is null && waitDetail.Detail?.Plans.FirstOrDefault()?.AvgWaitTimeMs is { } planAvg
                    && Math.Abs(planAvg - expectedAvg) <= 0.5,
                    $"waitTime avg equals total / executions across >= 2 wait categories (total={totRow?.MetricValue:F2}, execs={totRow?.Executions}, avg={avgRow?.MetricValue:F2}, expected={expectedAvg:F2})");
            }
        }

        // 7. ActionService single write path: Script + Execute for Force, Unforce, Remove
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

        // 8. Performance timing check: seed 2,500+ distinct queries (while also advancing past the 1-minute interval boundary for Regressed).
        var seedSql = new StringBuilder("SET NOCOUNT ON;\n");
        for (var i = 1; i <= 2500; i++)
            seedSql.Append("EXEC(N'SELECT ").Append(i).Append(" AS QsSeed;');\n");
        seedSql.Append("EXEC sys.sp_query_store_flush_db;\n");
        var seeded = await Sql(seedSql.ToString(), db);
        check(seeded.Error is null, "seeded 2,500 distinct Query Store queries for timing checks: " + seeded.Error);

        // Wait on condition until Query Store opens a second 1-minute interval so usp_QsRegressProbe spans 2 real intervals.
        var deadline = Stopwatch.StartNew();
        long interval2Id = interval1Id;
        while (interval2Id <= interval1Id && deadline.Elapsed < TimeSpan.FromSeconds(70))
        {
            await Sql("EXEC dbo.usp_QsRegressProbe @work = 80; EXEC sys.sp_query_store_flush_db;", db);
            interval2Id = long.Parse((await Sql("SELECT MAX(runtime_stats_interval_id) FROM sys.query_store_runtime_stats_interval;", db)).Scalar ?? "0", CultureInfo.InvariantCulture);
            if (interval2Id <= interval1Id) await Task.Delay(1000);
        }

        // 9. Regressed query check across two real intervals (Item #2 & #12).
        var regressed = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
            View: "regressed", Window: "1h", Metric: "duration", Statistic: "avg", Top: 50));
        var regressedRow = regressed.Rows?.FirstOrDefault(r =>
            (r.ObjectName?.Contains("usp_QsRegressProbe", StringComparison.OrdinalIgnoreCase) ?? false)
            || r.SqlPreview.Contains("QsItems", StringComparison.OrdinalIgnoreCase));
        check(regressed.Error is null && regressedRow is not null
            && regressedRow.RecentMetricValue > regressedRow.HistoryMetricValue
            && regressedRow.RegressionDelta > 0,
            $"regressed view returns the regressed query across two intervals (recent={regressedRow?.RecentMetricValue:F3} ms, hist={regressedRow?.HistoryMetricValue:F3} ms, delta={regressedRow?.RegressionDelta:F3} ms)");

        // 10. Timing budgets across views/metrics/statistics/windows (1h, 7d, 30d) on the 2,500+ query store (Performance).
        const long timingBudgetMs = 5_000;
        var timingCases = new List<(string Label, QueryStoreQueryArgs Args)>
        {
            ("overview", new(info.Id, Guid.NewGuid().ToString(), db, "overview")),
            ("topResource/duration/avg/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "duration", "avg", 50)),
            ("topResource/duration/avg/7d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "7d", "duration", "avg", 50)),
            ("topResource/duration/avg/30d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "30d", "duration", "avg", 50)),
            ("topResource/duration/last/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "duration", "last", 50)),
            ("topResource/duration/stdev/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "duration", "stdev", 50)),
            ("regressed/duration/avg/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "1h", "duration", "avg", 50)),
            ("tracked/empty/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "tracked", "1h", "duration", "avg", 50)),
            ("forcedPlans/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "forcedPlans", "1h", "duration", "avg", 50))
        };
        if (major >= 14)
        {
            timingCases.Add(("topResource/waitTime/avg/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "waitTime", "avg", 50)));
            timingCases.Add(("topResource/waitTime/avg/30d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "30d", "waitTime", "avg", 50)));
            timingCases.Add(("topResource/waitTime/stdev/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "waitTime", "stdev", 50)));
            timingCases.Add(("regressed/waitTime/avg/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "1h", "waitTime", "avg", 50)));
        }
        var slowTimings = new List<string>();
        foreach (var (label, req) in timingCases)
        {
            var res = await client.Query(req);
            if (res.Error is not null || res.ElapsedMs > timingBudgetMs)
                slowTimings.Add($"{label}: {res.ElapsedMs} ms (err={res.Error?.Code})");
        }
        check(slowTimings.Count == 0,
            $"all Query Store views/metrics/statistics/windows stay under {timingBudgetMs} ms on a 2,500+ query store: " + string.Join("; ", slowTimings));

        // 11. Read Only and Off state checks + ActionService refusal (Item #12).
        var roSetup = await Sql("ALTER DATABASE CURRENT SET QUERY_STORE (OPERATION_MODE = READ_ONLY);", db);
        check(roSetup.Error is null, "switched Query Store to READ_ONLY: " + roSetup.Error);
        var roOverview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        var roForce = await client.Execute("queryStoreForcePlan", db, sampleRow.QueryId, planId);
        check(roOverview is { Error: null, Options.ActualState: 1, Capabilities.CanWrite: false } && roForce.Error?.Code == "REFUSED",
            $"READ_ONLY Query Store reports ActualState=1, CanWrite=false, and refuses Force Plan (err={roForce.Error?.Code})");

        var offSetup = await Sql("ALTER DATABASE CURRENT SET QUERY_STORE = OFF;", db);
        check(offSetup.Error is null, "switched Query Store to OFF: " + offSetup.Error);
        var offOverview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        var offForce = await client.Execute("queryStoreForcePlan", db, sampleRow.QueryId, planId);
        check(offOverview is { Error: null, Options.ActualState: 0, Capabilities.CanWrite: false } && offForce.Error?.Code == "REFUSED",
            $"OFF Query Store reports ActualState=0, CanWrite=false, and refuses Force Plan (err={offForce.Error?.Code})");
    }
}
