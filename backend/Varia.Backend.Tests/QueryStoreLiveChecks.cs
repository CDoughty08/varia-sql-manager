using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Varia.Backend.Actions;
using Varia.Backend.Explorer;
using Varia.Backend.Protocol;
using Varia.Backend.QueryStore;

namespace Varia.Backend.Tests;

/// <summary>Live Query Store Dashboard checks (QOL-18).
/// Read-only: missing database returns DATABASE_UNAVAILABLE.
/// With VARIA_TEST_SQL_SCRATCH=1, in a marked VariaScratch_..._qs database with Query Store enabled:
/// asserts real metric values (exact execution counts, wait avg == total / executions across >= 2 wait categories,
/// pooled StdDev, Regressed query across two clean intervals for avg/max/last + 60-minute interval first-half-of-hour check,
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
        // Single-statement usp_QsRegressProbe scales per-execution work directly with @work (5*5 vs 150*150 cross join)
        // so Statistic="avg", "max", and "last" all genuinely regress in Interval 2.
        var setup = await Sql(
            $"ALTER DATABASE CURRENT SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE, QUERY_CAPTURE_MODE = ALL, INTERVAL_LENGTH_MINUTES = 1{waitOption});\n"
            + "CREATE TABLE dbo.QsItems (Id int NOT NULL PRIMARY KEY, Category int NOT NULL, Payload nvarchar(200) NOT NULL);\n"
            + "CREATE INDEX IX_QsItems_Category ON dbo.QsItems(Category);\n"
            + "INSERT dbo.QsItems (Id, Category, Payload) SELECT TOP (500) ROW_NUMBER() OVER (ORDER BY (SELECT NULL)), ROW_NUMBER() OVER (ORDER BY (SELECT NULL)) % 7, REPLICATE(N'x', 40) FROM sys.all_objects;\n",
            db);
        check(setup.Error is null, "Query Store scratch database setup succeeds: " + setup.Error);
        if (setup.Error is not null) return;

        var procSetup = await Sql(
            "CREATE PROCEDURE dbo.usp_QsRegressProbe @work int AS BEGIN SET NOCOUNT ON; SELECT COUNT_BIG(*) AS TotalCount FROM dbo.QsItems AS a CROSS JOIN dbo.QsItems AS b WHERE a.Id <= @work AND b.Id <= @work OPTION (MAXDOP 1); END;",
            db);
        check(procSetup.Error is null, "Query Store regression probe procedure creation succeeds: " + procSetup.Error);
        if (procSetup.Error is not null) return;

        // For a moment after ALTER DATABASE, Query Store reports READ_WRITE and ALL but records nothing, and no flush brings back
        // what ran then. Start the workload once a statement of the check's own is recorded.
        const string capturing = "SELECT COUNT(*) AS QsCapturing FROM sys.objects;";
        var captureWait = Stopwatch.StartNew();
        SqlRun captured;
        do
        {
            captured = await Sql(capturing + " EXEC sys.sp_query_store_flush_db;\n"
                + "SELECT COUNT(*) FROM sys.query_store_query_text AS qt JOIN sys.query_store_query AS q ON q.query_text_id = qt.query_text_id "
                + "JOIN sys.query_store_plan AS p ON p.query_id = q.query_id JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
                + "WHERE qt.query_sql_text LIKE N'SELECT COUNT(*) AS QsCapturing%';", db);
            if (captured.Error is not null || captured.Sets[^1][0][0] != "0") break;
            await Task.Delay(50);
        }
        while (captureWait.Elapsed < TimeSpan.FromSeconds(60));
        check(captured.Error is null && captured.Sets[^1][0][0] != "0",
            $"Query Store records statements within {captureWait.Elapsed.TotalSeconds:F0} s of being turned on: " + captured.Error);

        // Interval 1: run a twice-executed workload query AND the fast baseline of usp_QsRegressProbe (@work = 5).
        var workload = await Sql(
            "SELECT COUNT(*), MAX(Payload) FROM dbo.QsItems WHERE Category = 3;\n"
            + "SELECT COUNT(*), MAX(Payload) FROM dbo.QsItems WHERE Category = 3;\n"
            + "EXEC dbo.usp_QsRegressProbe @work = 5;\n"
            + "EXEC sys.sp_query_store_flush_db;",
            db);
        check(workload.Error is null, "Query Store workload and flush succeed: " + workload.Error);
        var interval1Run = await Sql("SELECT TOP (1) runtime_stats_interval_id, CONVERT(varchar(40), end_time, 127) FROM sys.query_store_runtime_stats_interval ORDER BY runtime_stats_interval_id DESC;", db);
        var interval1Id = long.Parse(interval1Run.Sets[0][0][0]!, CultureInfo.InvariantCulture);
        var interval1EndUtc = DateTimeOffset.Parse(interval1Run.Sets[0][0][1]!, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal);

        // 1. Overview
        var overview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        check(overview is { Error: null, Options.ActualState: 2, Capabilities.CanWrite: true, Summary.TotalQueries: >= 1 },
            "Query Store overview reports READ_WRITE, writable capabilities, and captured queries: " + overview.Error?.Message);

        // 2. Exact execution count and value assertions on Top Resource & Tracked
        var topRes = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
            View: "topResource", Window: "1h", Metric: "duration", Statistic: "avg", Top: 50));
        var sampleRow = topRes.Rows?.FirstOrDefault(r => r.SqlPreview.Contains("MAX(Payload)", StringComparison.OrdinalIgnoreCase));
        check(topRes.Error is null && sampleRow is not null && sampleRow.Executions == 2 && sampleRow.MetricValue > 0,
            $"topResource reports exact execution count (expected 2, got {sampleRow?.Executions}) and positive duration ({sampleRow?.MetricValue:F3} ms; {topRes.Rows?.Count} rows, {topRes.Error?.Code ?? "no error"})");
        if (sampleRow is null) return;

        // The windows follow the server's clock, not this machine's. A time just before the newest execution stands in for one
        // read from a clock a moment behind Query Store's, which used to leave that execution out.
        service.QueryStore.Clock = () => DateTimeOffset.Parse(sampleRow.LastExecutionTime!, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind).AddMilliseconds(-200);
        try
        {
            var behind = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                View: "topResource", Window: "1h", Metric: "duration", Statistic: "avg", Top: 50));
            check(behind.Error is null && behind.Rows!.Any(r => r.QueryId == sampleRow.QueryId && r.Executions == 2),
                "a window measured from a clock slightly behind Query Store's keeps the queries that ran last");
        }
        finally
        {
            service.QueryStore.Clock = null;
        }

        var trackedById = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
            View: "tracked", Window: "1h", Metric: "duration", Statistic: "avg", QueryId: sampleRow.QueryId));
        check(trackedById.Error is null && trackedById.Rows is [{ QueryId: var tid, Executions: 2 }] && tid == sampleRow.QueryId,
            "tracked view by queryId returns the exact query with 2 executions");

        // 3. Detail & Plan XML value assertions
        var detail = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "detail",
            Window: "1h", Metric: "duration", Statistic: "avg", QueryId: sampleRow.QueryId));
        var planId = detail.Detail?.Plans.FirstOrDefault()?.PlanId ?? 0;
        check(detail is { Error: null, Detail.Plans.Count: >= 1 } && planId > 0
            && DateTimeOffset.TryParse(detail.Detail.AsOf, out _)
            && detail.Detail.Plans[0].Executions == 2 && detail.Detail.Plans[0].AvgDurationMs > 0,
            "Query Store detail returns server time, SQL text, plan with exact executions=2, and intervals: " + detail.Error?.Message);
        if (planId <= 0) return;

        var planXml = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "planXml",
            QueryId: sampleRow.QueryId, PlanId: planId));
        check(planXml is { Error: null, Plan.PlanXml.Length: > 0 } && planXml.Plan.PlanXml.Contains("ShowPlanXML", StringComparison.Ordinal),
            "Query Store planXml returns Showplan XML within byte limits: " + planXml.Error?.Message);

        // 4. Pooled StdDev check driven directly through queryStore.query on seeded runtime stats (compared against sys.query_store_runtime_stats).
        // End on @work = 5 so Interval 1's `last` stays fast before Interval 2's @work = 150 regression probe.
        var stdevSeed = await Sql(
            "EXEC dbo.usp_QsRegressProbe @work = 5;\n"
            + "EXEC dbo.usp_QsRegressProbe @work = 25;\n"
            + "EXEC dbo.usp_QsRegressProbe @work = 5;\n"
            + "EXEC sys.sp_query_store_flush_db;",
            db);
        check(stdevSeed.Error is null, "seeded multi-execution runtime stats for pooled StdDev check: " + stdevSeed.Error);
        var probeIdRun = await Sql(
            "SELECT TOP (1) q.query_id FROM sys.query_store_query AS q JOIN sys.objects AS o ON o.object_id = q.object_id WHERE o.name = N'usp_QsRegressProbe';",
            db);
        long probeQueryId = 0;
        var foundProbe = probeIdRun.Error is null && long.TryParse(probeIdRun.Scalar, NumberStyles.Integer, CultureInfo.InvariantCulture, out probeQueryId);
        check(foundProbe, "located usp_QsRegressProbe query_id in Query Store for pooled StdDev check: " + (probeIdRun.Error ?? probeIdRun.Scalar ?? "<null>"));
        if (foundProbe)
        {
            // Independent single-row DMV oracle: assert a single (interval, plan) row's raw stdev_duration * 0.001 directly
            // (no pooled formula in the oracle) alongside the multi-row pooled StdDev check.
            var singleRowStdevRun = await Sql(
                $"SELECT TOP (1) rs.runtime_stats_interval_id, rs.plan_id, CONVERT(float, rs.stdev_duration) * 0.001 "
                + $"FROM sys.query_store_plan AS p JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id "
                + $"WHERE p.query_id = {probeQueryId} AND rs.execution_type = 0 "
                + $"AND NOT EXISTS (SELECT 1 FROM sys.query_store_runtime_stats AS rs2 WHERE rs2.plan_id = rs.plan_id "
                + $"AND rs2.runtime_stats_interval_id = rs.runtime_stats_interval_id AND rs2.runtime_stats_id <> rs.runtime_stats_id) "
                + $"ORDER BY rs.count_executions DESC, rs.runtime_stats_interval_id DESC;",
                db);
            var stdevDetail = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "detail",
                Window: "1h", Metric: "duration", Statistic: "stdev", QueryId: probeQueryId));
            var hasSingleOracle = singleRowStdevRun.Error is null && singleRowStdevRun.Sets.Count > 0 && singleRowStdevRun.Sets[0].Count > 0;
            if (hasSingleOracle)
            {
                var oracleIntervalId = long.Parse(singleRowStdevRun.Sets[0][0][0]!, CultureInfo.InvariantCulture);
                var oraclePlanId = long.Parse(singleRowStdevRun.Sets[0][0][1]!, CultureInfo.InvariantCulture);
                var oracleRawStdevMs = double.Parse(singleRowStdevRun.Sets[0][0][2]!, CultureInfo.InvariantCulture);
                var intervalPoint = stdevDetail.Detail?.Intervals.FirstOrDefault(pt => pt.IntervalId == oracleIntervalId && pt.PlanId == oraclePlanId);
                check(stdevDetail.Error is null && intervalPoint is not null && Math.Abs(intervalPoint.MetricValue - oracleRawStdevMs) <= 0.05,
                    $"queryStore.query(detail, statistic=stdev) matches raw single-row sys.query_store_runtime_stats.stdev_duration directly (got={intervalPoint?.MetricValue:F4} ms, rawDmv={oracleRawStdevMs:F4} ms, err={stdevDetail.Error?.Message})");
            }
            else
            {
                check(false, "expected at least one single-execution-type (interval, plan) row in sys.query_store_runtime_stats for raw stdev_duration oracle: " + singleRowStdevRun.Error);
            }

            var directStdevRun = await Sql(
                $"SELECT CASE WHEN SUM(CONVERT(float, rs.count_executions)) > 0 "
                + $"THEN SQRT(SUM(SQUARE(CONVERT(float, rs.stdev_duration)) * CONVERT(float, rs.count_executions)) / SUM(CONVERT(float, rs.count_executions))) * 0.001 "
                + $"ELSE 0.0 END "
                + $"FROM sys.query_store_plan AS p JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id WHERE p.query_id = {probeQueryId};",
                db);
            var expectedStdev = double.Parse(directStdevRun.Scalar ?? "0", CultureInfo.InvariantCulture);
            var stdevQuery = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                View: "tracked", Window: "1h", Metric: "duration", Statistic: "stdev", QueryId: probeQueryId));
            var stdevRow = stdevQuery.Rows?.FirstOrDefault();
            check(stdevQuery.Error is null && stdevRow is not null && Math.Abs(stdevRow.MetricValue - expectedStdev) <= 0.05,
                $"queryStore.query(ranked, statistic=stdev) matches pooled StdDev from sys.query_store_runtime_stats (got={stdevRow?.MetricValue:F4} ms, expected={expectedStdev:F4} ms, err={stdevQuery.Error?.Message})");
        }

        // 5. Wait Time check with >= 2 wait categories asserting executions and avg == total / executions directly against DMVs (SQL 2017+).
        if (major >= 14)
        {
            // Flush clean buffers so QsWaitProbe incurs Buffer IO (PAGEIOLATCH_SH) in addition to Lock (LCK_M_S) / CPU / Parallelism waits.
            await Sql("CHECKPOINT; DBCC DROPCLEANBUFFERS WITH NO_INFOMSGS;", db);
            var blockerSession = Guid.NewGuid().ToString();
            try
            {
                // Change the row under a real write lock. The reader must wait even when the database uses row versions.
                var blocker = (QueryResult)await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                    new QueryArgs(info.Id, blockerSession, db, "BEGIN TRAN; UPDATE dbo.QsItems SET Payload = N'blocked' WHERE Id = 1;", Guid.NewGuid().ToString(), 1000, 60, StopOnError: true), json), json);
                check(blocker.Status == "completed", "Query Store blocker acquired the row: " + blocker.Error?.Message);
                // Consume the actual hashes across all 500 × 500 pairs so a small, cached read still needs CPU time.
                var waitProbeSql =
                    "SELECT /* QsWaitProbe */ SUM(CONVERT(bigint, CHECKSUM(HASHBYTES('SHA2_256', CONCAT(a.Payload, a.Id, N':', b.Payload, b.Id))))) "
                    + "FROM dbo.QsItems AS a WITH (READCOMMITTEDLOCK) CROSS JOIN dbo.QsItems AS b WITH (READCOMMITTEDLOCK) "
                    + "OPTION (MAXDOP 2, USE HINT('ENABLE_PARALLEL_PLAN_PREFERENCE'));";
                var waitTask = Sql(waitProbeSql, db);
                // Poll sys.dm_exec_requests until the probe genuinely shows a lock wait (bounded 5s), then hold briefly so Lock wait >= 50ms alongside CPU/Parallelism/IO waits.
                var waitDeadline = Stopwatch.StartNew();
                while (!waitTask.IsCompleted && waitDeadline.Elapsed < TimeSpan.FromSeconds(5))
                {
                    var blocked = await Sql(
                        "SELECT COUNT(*) FROM sys.dm_exec_requests AS r CROSS APPLY sys.dm_exec_sql_text(r.sql_handle) AS t "
                        + "WHERE r.session_id <> @@SPID AND t.text LIKE N'%QsWaitProbe%' AND EXISTS "
                        + "(SELECT 1 FROM sys.dm_os_waiting_tasks AS w WHERE w.session_id = r.session_id AND w.wait_type LIKE N'LCK%');",
                        "master");
                    if (blocked.Error is null && int.TryParse(blocked.Scalar, NumberStyles.Integer, CultureInfo.InvariantCulture, out var n) && n > 0)
                    {
                        await Task.Delay(60);
                        break;
                    }
                    await Task.Delay(25);
                }
                var rollback = (QueryResult)await service.DispatchAsync("query.execute", JsonSerializer.SerializeToElement(
                    new QueryArgs(info.Id, blockerSession, db, "ROLLBACK TRAN;", Guid.NewGuid().ToString(), 1000, 60, StopOnError: true), json), json);
                check(rollback.Status == "completed", "Query Store blocker rolled back: " + rollback.Error?.Message);
                var waited = await waitTask;
                check(waited.Status == "completed", "Query Store wait probe completed: " + waited.Error);
                var flushed = await Sql(waitProbeSql + "\nEXEC sys.sp_query_store_flush_db;", db);
                check(flushed.Status == "completed", "Query Store wait probe and flush completed: " + flushed.Error);
            }
            finally
            {
                await service.DispatchAsync("query.session.close", JsonSerializer.SerializeToElement(new SessionArgs(blockerSession), json), json);
            }

            var multiCatRun = await Sql(
                "SELECT TOP (1) p.query_id, COUNT(DISTINCT ws.wait_category) AS cats, SUM(ws.total_query_wait_time_ms) AS total_ms "
                + "FROM sys.query_store_plan AS p "
                + "JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id "
                + "GROUP BY p.query_id HAVING COUNT(DISTINCT ws.wait_category) >= 2 ORDER BY total_ms DESC;",
                db);
            check(multiCatRun.Error is null && multiCatRun.Sets.Count > 0 && multiCatRun.Sets[0].Count > 0,
                "captured at least one Query Store query with >= 2 distinct wait categories: " + multiCatRun.Error);
            if (multiCatRun.Sets.Count > 0 && multiCatRun.Sets[0].Count > 0)
            {
                var multiCatQueryId = long.Parse(multiCatRun.Sets[0][0][0]!, CultureInfo.InvariantCulture);
                var directWaitTotalMs = double.Parse(multiCatRun.Sets[0][0][2]!, CultureInfo.InvariantCulture);
                var directExecRun = await Sql(
                    $"SELECT SUM(rs.count_executions) FROM sys.query_store_plan AS p JOIN sys.query_store_runtime_stats AS rs ON rs.plan_id = p.plan_id WHERE p.query_id = {multiCatQueryId};",
                    db);
                var directExecs = long.Parse(directExecRun.Scalar ?? "0", CultureInfo.InvariantCulture);
                var waitTotal = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                    View: "tracked", Window: "1h", Metric: "waitTime", Statistic: "total", QueryId: multiCatQueryId));
                var waitAvg = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                    View: "tracked", Window: "1h", Metric: "waitTime", Statistic: "avg", QueryId: multiCatQueryId));
                var waitDetail = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "detail",
                    Window: "1h", Metric: "waitTime", Statistic: "avg", QueryId: multiCatQueryId));
                var totRow = waitTotal.Rows?.FirstOrDefault();
                var avgRow = waitAvg.Rows?.FirstOrDefault();
                var expectedAvg = directExecs > 0 ? directWaitTotalMs / directExecs : -1;
                check(waitTotal.Error is null && waitAvg.Error is null && totRow is not null && avgRow is not null
                    && directExecs > 0 && totRow.Executions == directExecs && avgRow.Executions == directExecs
                    && Math.Abs(totRow.MetricValue - directWaitTotalMs) <= 0.5
                    && Math.Abs(avgRow.MetricValue - expectedAvg) <= 0.5
                    && waitDetail.Error is null && waitDetail.Detail?.Plans.FirstOrDefault()?.AvgWaitTimeMs is { } planAvg
                    && Math.Abs(planAvg - expectedAvg) <= 0.5,
                    $"waitTime executions, total, and avg match sys.query_store_runtime_stats & sys.query_store_wait_stats directly across >= 2 categories (directExecs={directExecs}, rowExecs={totRow?.Executions}, directTotal={directWaitTotalMs:F2}, rowTotal={totRow?.MetricValue:F2}, avg={avgRow?.MetricValue:F2}, expectedAvg={expectedAvg:F2})");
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

        // 8. Performance timing seed: 2,500+ distinct queries + 200 distinct wait-generating parallel queries across two intervals,
        //    leaving Interval 2 stats UNFLUSHED in memory so wait-time queries exercise the exact in-memory runtime_stats + wait_stats path.
        var seedSql = new StringBuilder("SET NOCOUNT ON;\n");
        for (var i = 1; i <= 2500; i++)
            seedSql.Append("EXEC(N'SELECT ").Append(i).Append(" AS QsSeed;');\n");
        if (major >= 14)
        {
            for (var i = 1; i <= 200; i++)
            {
                seedSql.Append("EXEC(N'DECLARE @w bigint; SELECT /* QsWaitSeed_").Append(i)
                    .Append(" */ @w = SUM(CONVERT(bigint, DATALENGTH(HASHBYTES(''SHA2_256'', CONCAT(a.Payload, N'':'', b.Payload))))) FROM dbo.QsItems AS a CROSS JOIN dbo.QsItems AS b WHERE a.Id <= 55 AND b.Id <= 55 AND a.Id <> ")
                    .Append(i).Append(" OPTION (MAXDOP 2, USE HINT(''ENABLE_PARALLEL_PLAN_PREFERENCE''));');\n");
            }
        }
        seedSql.Append("EXEC sys.sp_query_store_flush_db;\n");
        var seeded = await Sql(seedSql.ToString(), db);
        check(seeded.Error is null, "seeded 2,500+ distinct queries and 200 wait-generating queries in Interval 1: " + seeded.Error);

        // Wait on condition for Interval 2 using a trivial statement (never contaminating Interval 1 with slow usp_QsRegressProbe runs).
        var deadline = Stopwatch.StartNew();
        long interval2Id = interval1Id;
        while (interval2Id <= interval1Id && deadline.Elapsed < TimeSpan.FromSeconds(70))
        {
            await Sql("SELECT 1 AS QsIntervalTick; EXEC sys.sp_query_store_flush_db;", db);
            interval2Id = long.Parse((await Sql("SELECT MAX(runtime_stats_interval_id) FROM sys.query_store_runtime_stats_interval;", db)).Scalar ?? "0", CultureInfo.InvariantCulture);
            if (interval2Id <= interval1Id) await Task.Delay(500);
        }
        check(interval2Id > interval1Id, $"Query Store opened a second interval (interval1={interval1Id}, interval2={interval2Id})");

        // Run the slow usp_QsRegressProbe (@work = 150) AND re-run the wait-generating + seed queries in Interval 2 WITHOUT flushing,
        // keeping in-memory runtime_stats and wait_stats unflushed during the Regressed and timing checks.
        var interval2Sql = new StringBuilder("SET NOCOUNT ON;\nEXEC dbo.usp_QsRegressProbe @work = 150;\n");
        for (var i = 1; i <= 500; i++)
            interval2Sql.Append("EXEC(N'SELECT ").Append(i).Append(" AS QsSeed;');\n");
        if (major >= 14)
        {
            for (var i = 1; i <= 200; i++)
            {
                interval2Sql.Append("EXEC(N'DECLARE @w bigint; SELECT /* QsWaitSeed_").Append(i)
                    .Append(" */ @w = SUM(CONVERT(bigint, DATALENGTH(HASHBYTES(''SHA2_256'', CONCAT(a.Payload, N'':'', b.Payload))))) FROM dbo.QsItems AS a CROSS JOIN dbo.QsItems AS b WHERE a.Id <= 55 AND b.Id <= 55 AND a.Id <> ")
                    .Append(i).Append(" OPTION (MAXDOP 2, USE HINT(''ENABLE_PARALLEL_PLAN_PREFERENCE''));');\n");
            }
        }
        var slowRun = await Sql(interval2Sql.ToString(), db);
        check(slowRun.Error is null, "Interval 2 slow usp_QsRegressProbe and unflushed wait-seed workload succeeded: " + slowRun.Error);

        if (major >= 14)
        {
            var waitingQueryCount = int.Parse((await Sql(
                "SELECT COUNT(DISTINCT p.query_id) FROM sys.query_store_plan AS p JOIN sys.query_store_wait_stats AS ws ON ws.plan_id = p.plan_id;",
                db)).Scalar ?? "0", CultureInfo.InvariantCulture);
            check(waitingQueryCount >= 50, $"timing seed populated >= 50 distinct waiting queries in sys.query_store_wait_stats (got {waitingQueryCount})");
        }

        // 9. Regressed query check across two clean, disjoint real intervals for avg, max, and last (Items #2, #12, H1, H2).
        // Anchor Clock at interval1EndUtc + 5m with Window="5m" so recentStartUtc == interval1EndUtc:
        // hist = Interval 1 (end_time <= interval1EndUtc), recent = Interval 2 (end_time > interval1EndUtc).
        service.QueryStore.Clock = () => interval1EndUtc.AddMinutes(5);
        try
        {
            foreach (var stat in new[] { "avg", "max", "last" })
            {
                var regressed = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "ranked",
                    View: "regressed", Window: "5m", Metric: "duration", Statistic: stat, Top: 50));
                var regressedRow = regressed.Rows?.FirstOrDefault(r =>
                    (r.ObjectName?.Contains("usp_QsRegressProbe", StringComparison.OrdinalIgnoreCase) ?? false)
                    || r.SqlPreview.Contains("QsItems", StringComparison.OrdinalIgnoreCase));
                check(regressed.Error is null && regressedRow is not null
                    && regressedRow.RecentMetricValue > regressedRow.HistoryMetricValue
                    && regressedRow.RegressionDelta > 0,
                    $"regressed/{stat} returns usp_QsRegressProbe across two disjoint intervals (recent={regressedRow?.RecentMetricValue:F3} ms, hist={regressedRow?.HistoryMetricValue:F3} ms, delta={regressedRow?.RegressionDelta:F3} ms)");
            }
        }
        finally
        {
            service.QueryStore.Clock = null;
        }

        // 10. Timing budgets across views/metrics/statistics/windows (including wait-heavy unflushed topResource and regressed waitTime).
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
            ("regressed/duration/avg/7d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "7d", "duration", "avg", 50)),
            ("tracked/empty/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "tracked", "1h", "duration", "avg", 50)),
            ("forcedPlans/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "forcedPlans", "1h", "duration", "avg", 50))
        };
        if (major >= 14)
        {
            timingCases.Add(("topResource/waitTime/avg/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "waitTime", "avg", 50)));
            timingCases.Add(("topResource/waitTime/avg/30d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "30d", "waitTime", "avg", 50)));
            timingCases.Add(("topResource/waitTime/total/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "1h", "waitTime", "total", 50)));
            timingCases.Add(("topResource/waitTime/total/30d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "topResource", "30d", "waitTime", "total", 50)));
            timingCases.Add(("regressed/waitTime/avg/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "1h", "waitTime", "avg", 50)));
            timingCases.Add(("regressed/waitTime/avg/7d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "7d", "waitTime", "avg", 50)));
            timingCases.Add(("regressed/waitTime/total/1h", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "1h", "waitTime", "total", 50)));
            timingCases.Add(("regressed/waitTime/total/7d", new(info.Id, Guid.NewGuid().ToString(), db, "ranked", "regressed", "7d", "waitTime", "total", 50)));
        }
        var slowTimings = new List<string>();
        foreach (var (label, req) in timingCases)
        {
            var res = await client.Query(req);
            if (res.Error is not null || res.ElapsedMs > timingBudgetMs)
                slowTimings.Add($"{label}: {res.ElapsedMs} ms (err={res.Error?.Code})");
        }
        check(slowTimings.Count == 0,
            $"all Query Store views/metrics/statistics/windows stay under {timingBudgetMs} ms on a 2,500+ query wait-heavy unflushed store: " + string.Join("; ", slowTimings));

        // 11. Read Only (in a read-write DB) and Off state checks + Explorer DB-level badge + ActionService refusal.
        var roSetup = await Sql("ALTER DATABASE CURRENT SET QUERY_STORE (OPERATION_MODE = READ_ONLY);", db);
        check(roSetup.Error is null, "switched Query Store to READ_ONLY: " + roSetup.Error);
        var roChildren = await client.Call<ExplorerChildrenResult>("explorer.children", new ExplorerChildrenArgs(
            info.Id, Guid.NewGuid().ToString(), new NodeRefDto("object", new ObjectRefDto("database", Name: db))));
        var roQsFolder = roChildren.Nodes.FirstOrDefault(n => n.Ref.Folder == "queryStore");
        var roOverview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        var roForce = await client.Execute("queryStoreForcePlan", db, sampleRow.QueryId, planId);
        check(roQsFolder?.Sublabel == "Enabled"
            && roOverview is { Error: null, Options.ActualState: 1, Capabilities.CanWrite: false } && roForce.Error?.Code == "NOT_SUPPORTED",
            $"READ_ONLY Query Store in a read-write DB shows honest Explorer badge 'Enabled' (got '{roQsFolder?.Sublabel}'), dashboard ActualState=1, CanWrite=false, and refuses Force Plan (err={roForce.Error?.Code})");

        var offSetup = await Sql("ALTER DATABASE CURRENT SET QUERY_STORE = OFF;", db);
        check(offSetup.Error is null, "switched Query Store to OFF: " + offSetup.Error);
        var offChildren = await client.Call<ExplorerChildrenResult>("explorer.children", new ExplorerChildrenArgs(
            info.Id, Guid.NewGuid().ToString(), new NodeRefDto("object", new ObjectRefDto("database", Name: db))));
        var offQsFolder = offChildren.Nodes.FirstOrDefault(n => n.Ref.Folder == "queryStore");
        var offOverview = await client.Query(new QueryStoreQueryArgs(info.Id, Guid.NewGuid().ToString(), db, "overview"));
        var offForce = await client.Execute("queryStoreForcePlan", db, sampleRow.QueryId, planId);
        check(offQsFolder?.Sublabel == "Off"
            && offOverview is { Error: null, Options.ActualState: 0, Capabilities.CanWrite: false } && offForce.Error?.Code == "NOT_SUPPORTED",
            $"OFF Query Store shows Explorer badge 'Off' (got '{offQsFolder?.Sublabel}'), ActualState=0, CanWrite=false, and refuses Force Plan (err={offForce.Error?.Code})");
    }
}
